# F12 — Payment Resilience

**Phase:** 3 · **Modules:** 2.4 Resilience · **Depends on:** F10, F11

## Goal

When Stripe is slow or unreachable, SlotWise degrades gracefully: **keep the slot held, don't hammer the provider, retry later, tell the customer honestly.**

## Policies (`@nestjs/resilience`) on `PaymentProvider` calls

The Stripe SDK's own retries are off (`maxNetworkRetries: 0`) so these policies are the only ones in play.

| Policy              | Setting (start values, tune with tests)                                                                                                                                                                                                                                          |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Timeout             | 3 s per call (also passed as the SDK `timeout`)                                                                                                                                                                                                                                  |
| Retry               | 2 retries, exponential backoff + jitter (200 ms, 800 ms), **only** on `ProviderUnavailableError` (connection errors, 5xx, 429, timeouts), **never** on declines or other 4xx. Safe because every call carries the Stripe idempotency key. On 429 honour `Retry-After` if larger. |
| Circuit breaker     | Opens after 50% failures over ≥ 10 calls in 30 s; half-open after 30 s with 3 trial calls. One breaker for Stripe, state in Redis so all instances agree. Declines don't count as failures.                                                                                      |
| Bulkhead (optional) | Max 20 concurrent Stripe calls per instance (also keeps us under Stripe's rate limits).                                                                                                                                                                                          |

## Behaviour when Stripe is unavailable

1. Breaker open (or retries exhausted) on `POST /deposit`:
   - Payment stays `PENDING` without a `providerPaymentId`, `failureCode = PROVIDER_UNAVAILABLE`.
   - Booking hold is **extended** (e.g. to 30 min, max once) so the customer doesn't lose the slot.
   - Enqueue `payment-retry` job (`jobId = payment-retry-${paymentId}`) with backoff 1, 2, 5, 10 min; it creates the PaymentIntent with the same idempotency key (`payment.id`).
   - Respond `202 { status: "PENDING_PROVIDER", retryAfterSec }` — not a 500. The client polls `GET /me/payments/:id` (or retries the deposit call), which returns the `clientSecret` once the intent exists.
2. Retry job succeeds → normal flow (customer confirms, webhook confirms the booking).
3. Retries exhausted before hold expiry → hold expires, customer gets "we couldn't process your payment, your slot was released" email; audited.
4. Refund and cancel calls that fail the same way are retried by a job too (`refund-retry-${refundId}`, `cancel-intent-${paymentId}`); they never block the staff request.

## Observability

- Metrics: breaker state changes, Stripe latency per operation, retry counts, Stripe error types (Observe).
- `/ready` does **not** fail when Stripe is down (it's not our dependency to restart for).
- Platform admin sees breaker state on the admin dashboard (F19).

## Acceptance criteria (use `FakeStripeProvider` in e2e)

- Provider in "down" mode: deposit returns 202 `PENDING_PROVIDER`, hold extended; after 10 failures the breaker opens and further calls fail fast (< 10 ms) without reaching the provider.
- Provider back up: half-open trial succeeds, breaker closes, queued retries create the intent and bookings confirm.
- A card decline (`StripeCardError`) and other 4xx are not retried and don't trip the breaker.
- A 429 is retried after the backoff.
- No duplicate PaymentIntent or refund across retries (same idempotency key on every attempt).
