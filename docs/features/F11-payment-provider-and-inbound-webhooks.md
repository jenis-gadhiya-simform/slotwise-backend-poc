# F11 — Stripe Provider & Inbound Webhooks

**Phase:** 3 · **Modules:** 2.15 Webhooks · **Depends on:** F10

## Goal

Talk to **Stripe** behind a provider interface, and receive its events the production way: **verify signature → dedupe → acknowledge fast → process asynchronously**.

## Provider layer

`src/shared/payments/` (shared module, owns the Stripe client like `SharedRedisModule` owns Redis):

- `PaymentProvider` interface — `createPaymentIntent`, `getPaymentIntent`, `cancelPaymentIntent`, `createRefund`, `getRefund`, `parseWebhook(rawBody, headers)`. Feature code only sees this interface and our own types (no `Stripe.*` types leak out), so another provider could be added later.
- `StripePaymentProvider` — the only class that imports `stripe`. One `new Stripe(env.STRIPE_SECRET_KEY, { apiVersion, maxNetworkRetries: 0, timeout })` client. Maps Stripe errors to ours:

| Stripe error                                                    | Ours                                     | Retry (F12)? |
| --------------------------------------------------------------- | ---------------------------------------- | ------------ |
| `StripeCardError` (402)                                         | `ProviderDeclinedError` (`decline_code`) | no           |
| `StripeInvalidRequestError`, `StripeIdempotencyError` (400/404) | `ProviderRequestError` — our bug, logged | no           |
| `StripeAuthenticationError`, `StripePermissionError` (401/403)  | `ProviderConfigError` — alert            | no           |
| `StripeRateLimitError` (429)                                    | `ProviderUnavailableError`               | yes          |
| `StripeConnectionError`, `StripeAPIError` (5xx), timeout        | `ProviderUnavailableError`               | yes          |

- `FakeStripeProvider` (`test/support/`) — in-memory implementation for e2e: controllable outcomes, latency and "down" mode, and it emits **signed** Stripe-shaped events (`stripe.webhooks.generateTestHeaderString`) — sometimes twice, sometimes out of order — so dedupe and ordering logic are exercised without the network. Tests override `PaymentProvider` with it (like `PasswordHasher`).

## Local development

- Stripe **test mode** keys (`sk_test_…`) in `.env`.
- Forward events with the Stripe CLI: `stripe listen --forward-to localhost:3000/webhooks/stripe` — it prints the `whsec_…` to put in `STRIPE_WEBHOOK_SECRETS`.
- Trigger events with `stripe trigger payment_intent.succeeded` (or pay with test cards: `4242 4242 4242 4242` success, `4000 0000 0000 0002` declined, `4000 0027 6000 3184` 3-DS required).
- Stripe resends an event with `stripe events resend evt_…` — handy to check dedupe by hand.

## Receiving: `POST /webhooks/stripe` (`@Public()`, `@SkipThrottle()` or a high limit)

Use `@nestjs/webhooks` for the receiving pipeline:

1. **Raw body required** — the signature is over the exact bytes; enable raw body for this route.
2. **Signature:** header `Stripe-Signature: t=…,v1=…`. Verify with `stripe.webhooks.constructEvent(rawBody, header, secret, 300)` (HMAC-SHA256, constant-time compare, rejects `|now - t| > 300 s`). `STRIPE_WEBHOOK_SECRETS` holds up to two secrets during rotation: try each, accept if one verifies. Failure → 400, nothing stored (count only in logs, no payload).
3. **Livemode check:** reject an event whose `livemode` doesn't match the key in use (test event in production or vice versa).
4. **Dedupe:** insert into `inbound_webhook_event (provider, event_id, type, payload jsonb, received_at, processed_at, status, attempts, last_error)` with `UNIQUE (provider, event_id)` (`evt_…`). Unique violation → already seen → `200` and stop.
5. **Ack fast:** enqueue job `webhook-process` with `jobId = stripe-${eventId}`, return `200` within ~50 ms. Never do business logic in the request. (Stripe retries non-2xx deliveries for up to 3 days and disables endpoints that keep failing.)
6. **Process (worker):** events handled (endpoint subscribed to exactly these in the Stripe dashboard):
   - `payment_intent.succeeded` → Payment `SUCCEEDED`, Booking `HELD → CONFIRMED` (or refund if orphaned), audit (`actorType = WEBHOOK`), outbox `booking.confirmed` + `payment.succeeded`, enqueue confirmation email, schedule reminders.
   - `payment_intent.processing` → Payment `PROCESSING`.
   - `payment_intent.payment_failed` → keep `PENDING`, store `failureCode`; booking stays `HELD` until expiry so the customer can retry with another card on the same intent.
   - `payment_intent.canceled` → Payment `CANCELED`.
   - `refund.updated` / `charge.refunded` → update the `Refund` row, `refundedMinor`, payment status; outbox `payment.refunded`.
   - **Ordering:** Stripe does not guarantee order. Apply transitions only if they move forward (state machine); a late `payment_intent.processing` after `succeeded` is ignored. When in doubt, re-read the object from Stripe (`getPaymentIntent`) and apply its current state. Use `SELECT … FOR UPDATE` on the payment row.
   - Find the row by `metadata.paymentId`, check `providerPaymentId` matches; unknown intent → mark event `IGNORED`.
   - Idempotent: re-running the same event is a no-op.

## Reconciliation job

Every 15 min (`MaintenanceModule`): payments `PENDING`/`PROCESSING` with a `providerPaymentId` for > 10 min → `getPaymentIntent` and apply its status (covers lost webhooks or a disabled endpoint).

## Config

| Variable                 | Notes                                                                                      |
| ------------------------ | ------------------------------------------------------------------------------------------ |
| `STRIPE_SECRET_KEY`      | See F10.                                                                                   |
| `STRIPE_WEBHOOK_SECRETS` | Comma-separated signing secrets (`whsec_…`), max 2. From the dashboard or `stripe listen`. |

Dependency: `stripe` (official Node SDK).

## Observability

Platform admins see webhook logs (F19): received, signature failures (count only, no payload), processing errors, retries. Failed processing after 5 attempts → dead-letter + alert.

## Acceptance criteria

- Bad signature → 400 and nothing stored. Timestamp older than 300 s → 400. Test-mode event against a live key → 400.
- Same event delivered 3 times → booking confirmed once, one audit entry, one email.
- `payment_intent.succeeded` delivered before `payment_intent.processing` → final state SUCCEEDED.
- Webhook endpoint p95 < 100 ms (only verify + insert + enqueue).
- With webhooks turned off entirely, reconciliation still confirms the booking.
- One manual end-to-end run against Stripe test mode (`stripe listen`) documented in the implementation summary; CI uses `FakeStripeProvider` only (no network, no Stripe keys in CI).
