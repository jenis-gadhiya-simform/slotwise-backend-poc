# F10 — Deposits & Payments

**Phase:** 3 · **Modules:** 2.5 Idempotency, 1.12 Money · **Depends on:** F07, F11 (Stripe), F12 (resilience)

## Goal

A customer pays a deposit through **Stripe** to turn a `HELD` booking into `CONFIRMED`. A double-click, a browser retry or a flaky network **charges once**.

## Stripe setup

- **One platform Stripe account** (SlotWise collects deposits; no Stripe Connect in v1 — see [Follow-ups](#follow-ups)).
- **PaymentIntents API** with the **Payment Element** on the frontend: the server creates the intent, the browser confirms it with the `client_secret` (cards, UPI, 3-D Secure — mandatory for Indian cards — all handled by Stripe.js).
- Currency `inr`, amount in paise (Stripe's smallest unit for INR, so `amountMinor` goes through unchanged).
- Official SDK `stripe` (Node), API version pinned in code (`apiVersion`), SDK retries off (`maxNetworkRetries: 0`) because F12 owns retries.

## Data model

```prisma
enum PaymentProvider { STRIPE }
enum PaymentStatus   { PENDING PROCESSING SUCCEEDED FAILED CANCELED REFUNDED PARTIALLY_REFUNDED }
enum RefundStatus    { PENDING SUCCEEDED FAILED CANCELED }

model Payment {
  id                 String          @id @default(uuid(7)) @db.Uuid
  tenantId           String          @map("tenant_id") @db.Uuid
  bookingId          String          @map("booking_id") @db.Uuid
  amountMinor        Int             @map("amount_minor")          // paise, INR
  status             PaymentStatus
  provider           PaymentProvider @default(STRIPE)
  providerPaymentId  String?         @unique @map("provider_payment_id") // Stripe PaymentIntent id "pi_…"
  idempotencyKey     String          @map("idempotency_key")       // client's Idempotency-Key
  failureCode        String?         @map("failure_code")          // last Stripe decline_code / our code
  refundedMinor      Int             @default(0) @map("refunded_minor")
  createdAt          DateTime        @default(now()) @map("created_at") @db.Timestamptz(3)
  updatedAt          DateTime        @updatedAt @map("updated_at") @db.Timestamptz(3)
  @@unique([tenantId, idempotencyKey])
  @@map("payment")
}

model Refund {
  id                String       @id @default(uuid(7)) @db.Uuid   // sent to Stripe as the idempotency key
  tenantId          String       @map("tenant_id") @db.Uuid
  paymentId         String       @map("payment_id") @db.Uuid
  amountMinor       Int          @map("amount_minor")
  status            RefundStatus
  providerRefundId  String?      @unique @map("provider_refund_id") // "re_…"
  reason            String?
  createdAt         DateTime     @default(now()) @map("created_at") @db.Timestamptz(3)
  @@map("refund")
}
```

- Partial unique index: one live deposit per booking — `CREATE UNIQUE INDEX ON payment (booking_id) WHERE status IN ('PENDING','PROCESSING','SUCCEEDED')`.
- Both tables are tenant-owned: `tenant_id` first in indexes, RLS `tenant_isolation` policy.
- The `client_secret` is **not stored**; it is read back from Stripe when needed (`paymentIntents.retrieve`) and never logged.

## Flow

```mermaid
sequenceDiagram
    participant C as Customer (Stripe.js)
    participant API as SlotWise API
    participant S as Stripe
    participant Q as Queue
    C->>API: POST /me/bookings/:id/deposit (Idempotency-Key: k1)
    API->>API: idempotency check (k1) → first time
    API->>API: booking HELD & hold not expired? create Payment PENDING
    API->>S: paymentIntents.create({ amount, currency: inr, metadata }, { idempotencyKey: payment.id })
    S-->>API: { id: pi_123, status: requires_payment_method, client_secret }
    API-->>C: 201 { paymentId, status: PENDING, clientSecret }
    C->>API: retry POST … (Idempotency-Key: k1)
    API-->>C: 201 same stored response (no second intent)
    C->>S: stripe.confirmPayment(clientSecret) (card / UPI / 3-DS)
    S->>API: webhook payment_intent.succeeded (F11)
    API->>Q: process event
    Q->>API: Payment SUCCEEDED + Booking CONFIRMED (one tx, audited, outbox events)
```

PaymentIntent metadata: `{ paymentId, bookingId, tenantId }` — the webhook worker uses `paymentId` to find our row (and checks it against `providerPaymentId`).

### Status mapping (Stripe → ours)

| Stripe PaymentIntent status / event                                             | `PaymentStatus`                                                                |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `requires_payment_method`, `requires_confirmation`, `requires_action`           | `PENDING`                                                                      |
| `processing` / `payment_intent.processing` (e.g. UPI awaiting approval)         | `PROCESSING`                                                                   |
| `succeeded` / `payment_intent.succeeded`                                        | `SUCCEEDED`                                                                    |
| `payment_intent.payment_failed` (intent goes back to `requires_payment_method`) | stays `PENDING`, `failureCode` = `last_payment_error.decline_code` (or `code`) |
| `canceled` / `payment_intent.canceled`                                          | `CANCELED` (or `FAILED` when Stripe canceled it after failures)                |
| `charge.refunded` / `refund.updated`                                            | `PARTIALLY_REFUNDED` / `REFUNDED` (from `refundedMinor`)                       |

A declined card is **not terminal** in Stripe: the same PaymentIntent can be confirmed again with another card, so a retry from the customer reuses it (see Rules).

## Idempotency (2.5)

Use `@nestjs/idempotency` on `POST /me/bookings/:id/deposit`, `POST /public/:slug/bookings` and refund endpoints:

- Client sends `Idempotency-Key` (UUID). Missing → 400 on these routes.
- Key is scoped to `(actor, route)`; stored in Redis/Postgres with request fingerprint (hash of body) and the response, TTL 24 h.
- Same key + same body while the first request is **still running** → 409 `REQUEST_IN_PROGRESS` (lock).
- Same key + same body after completion → replay the stored status and body.
- Same key + **different** body → 422 `IDEMPOTENCY_KEY_REUSED`.
- **Second layer:** we pass our `payment.id` (refunds: `refund.id`) as Stripe's `idempotencyKey` request option, so even if our layer fails, Stripe returns the same object for 24 h instead of creating a second one. Stripe answers a reused key with different parameters with an `StripeIdempotencyError` → log + 500 (it is our bug, never the customer's).
- **Third layer:** the partial unique index above.

## Rules

- Can only pay a `HELD` booking whose hold hasn't expired → else 409 `HOLD_EXPIRED` (customer must re-book).
- Starting payment extends the hold by 5 min once, so slow 3-DS / UPI flows don't lose the slot.
- Amount comes from the booking (`depositMinor`), **never** from the request body.
- If the booking already has a `PENDING` payment (e.g. the first card was declined, or a new `Idempotency-Key`), return **that** payment with a fresh `clientSecret` instead of creating a second intent.
- Booking is confirmed **only** by the verified Stripe webhook (or the reconciliation job asking Stripe), never by the client saying "it worked" (the Stripe.js result is only for UI).
- When the hold expires with a `PENDING` / `PROCESSING` payment, the expiry job **cancels the PaymentIntent** (`paymentIntents.cancel`) so the customer can no longer pay for a released slot.
- If `payment_intent.succeeded` still arrives for a booking that already expired/was cancelled (race) → auto-refund and notify, alert `booking.payment_orphaned`.
- Refunds: `POST /bookings/:id/refund {amountMinor?}` (Owner/Manager), partial allowed, sum of refunds ≤ `amountMinor`, idempotent (one `Refund` row per request, its id is Stripe's idempotency key), audited. `refunds.create({ payment_intent, amount })`; the final state comes from the `refund.updated` / `charge.refunded` webhook.
- Never log card data, `client_secret` or the full Stripe payload in request logs.

## Config

| Variable                 | Notes                                                                           |
| ------------------------ | ------------------------------------------------------------------------------- |
| `STRIPE_SECRET_KEY`      | `sk_test_…` locally / CI, `sk_live_…` in production. Required when payments on. |
| `STRIPE_WEBHOOK_SECRETS` | Comma-separated `whsec_…` (F11; two during rotation).                           |
| `STRIPE_API_VERSION`     | Optional; defaults to the version pinned in code.                               |

The publishable key (`pk_…`) belongs to the frontend only.

## Acceptance criteria

- 10 parallel deposit requests with the same key → exactly one `paymentIntents.create` call, all responses identical.
- Same key, different booking id → 422.
- A declined test card (`4000 0000 0000 0002`) leaves the payment `PENDING` with a `failureCode`; paying again with `4242 4242 4242 4242` confirms the booking — one PaymentIntent in total.
- Hold expiry cancels the PaymentIntent; a `payment_intent.succeeded` for an expired hold triggers a refund and a `booking.payment_orphaned` alert.
- All amounts in tests are integer paise; `₹1,23,456.00` formatting (Indian grouping) is checked.

## Follow-ups

- **Stripe Connect** (each tenant onboards its own Stripe account; deposits settle to the business, platform fee via `application_fee_amount`). Needs tenant onboarding, `Stripe-Account` on every call and Connect webhooks — a later version of this feature.
- Stripe India onboarding is restricted for new accounts; confirm account eligibility (or use the test mode only) before relying on live mode.
