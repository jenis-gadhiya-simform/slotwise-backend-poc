# F07 — Bookings & Concurrency

**Phase:** 1 · **Modules:** 1.8 Concurrency, 1.12 · **Depends on:** F05, F06, F09 (audit hook)

**Status:** ✅ Completed — **v1** (2026-12-24) · [Implementation summary](#implementation-summary-v1)

## Goal

Create, reschedule and cancel bookings with **zero double bookings**, even when two customers click the same 10:00 slot in the same millisecond.

## Data model

```prisma
enum BookingStatus { HELD CONFIRMED CANCELLED EXPIRED COMPLETED NO_SHOW }

model Booking {
  id                String        @id @default(uuid(7)) @db.Uuid
  tenantId          String        @map("tenant_id") @db.Uuid
  staffId           String        @map("staff_id") @db.Uuid
  serviceId         String        @map("service_id") @db.Uuid
  customerId        String        @map("customer_id") @db.Uuid       // tenant-scoped Customer (F08)
  startAt           DateTime      @map("start_at") @db.Timestamptz(3) // UTC
  endAt             DateTime      @map("end_at")   @db.Timestamptz(3) // start + duration + buffer
  status            BookingStatus
  holdExpiresAt     DateTime?     @map("hold_expires_at") @db.Timestamptz(3)
  priceMinor        Int           @map("price_minor")
  depositMinor      Int           @map("deposit_minor")
  source            String                                           // ONLINE | STAFF
  notes             String?
  version           Int           @default(0)                        // optimistic locking for edits
  cancelledAt       DateTime?     @map("cancelled_at") @db.Timestamptz(3)
  cancelReason      String?       @map("cancel_reason")
  createdAt         DateTime      @default(now()) @map("created_at") @db.Timestamptz(3)
  @@index([tenantId, startAt, id])
  @@index([tenantId, customerId, startAt])
  @@map("booking")
}
```

## Preventing double bookings — the core of 1.8

**Primary guard: exclusion constraint** (custom SQL in a `--create-only` migration; Prisma can't express it):

```sql
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE booking ADD CONSTRAINT booking_no_overlap
  EXCLUDE USING gist (staff_id WITH =, tstzrange(start_at, end_at, '[)') WITH &&)
  WHERE (status IN ('HELD', 'CONFIRMED'));
```

The second concurrent insert fails with SQLSTATE `23P01` → map to `409 SLOT_TAKEN`. `[)` means a 10:00–10:45 booking doesn't conflict with one starting at 10:45.

**The expired-hold problem:** the constraint's `WHERE` can't use `now()`, so an expired-but-not-yet-cleaned `HELD` row still blocks. Solution, in the same transaction before insert:

```sql
UPDATE booking SET status = 'EXPIRED'
WHERE tenant_id = $1 AND staff_id = $2 AND status = 'HELD' AND hold_expires_at < now()
  AND tstzrange(start_at, end_at, '[)') && tstzrange($3, $4, '[)');
```

**Learning comparison (document in `docs/perf/concurrency.md`):** also implement the alternative with `SELECT ... FROM staff WHERE id = $1 FOR UPDATE` (serialize per staff) then check-and-insert, and show with a load test (e.g. 50 parallel requests for one slot via `autocannon`/k6) that:

- naive check-then-insert → double bookings,
- `FOR UPDATE` → correct but serialized,
- exclusion constraint → correct, no app lock, exactly one 201 and 49 × 409.

Keep the constraint as the production mechanism.

## Flows

**Create (customer, public):** `POST /public/:slug/bookings` + `Idempotency-Key`

1. Validate service/staff/slot against availability rules (notice, horizon, working hours) — cheap pre-check for a good error, not the safety net.
2. Upsert tenant `Customer` for the signed-in account.
3. Transaction: release overlapping expired holds → insert `HELD` with `hold_expires_at = now() + 10 min` → audit entry → outbox event `booking.held`.
4. If `depositMinor = 0`, insert directly as `CONFIRMED`.
5. Return booking + `paymentRequired`.

**Create (staff side):** `POST /bookings` by Receptionist/Manager/Owner, or Staff for own calendar; may skip deposit (`CONFIRMED` immediately, `depositWaived = true`, audited).

**Reschedule:** `POST /bookings/:id/reschedule {startAt, staffId?, version}`

- One `UPDATE` of `start_at/end_at/staff_id` — the exclusion constraint checks the new range atomically. Compare-and-set on `version` → `409 STALE_BOOKING` if someone else edited it.
- Customer: only own `CONFIRMED` bookings, at least N hours before start (tenant policy). Deposit carries over.
- Audit records before/after times; reminders rescheduled (F15); events `booking.rescheduled`.

**Cancel:** `POST /bookings/:id/cancel {reason}` — status → `CANCELLED`, frees slot immediately. Refund policy (tenant setting): full deposit refund if cancelled ≥ 24 h before, else none. Refund goes through F10.

**Complete:** `POST /bookings/:id/complete` (staff on own, managers on any).

## API summary

| Method | Path                                                            | Who                    |
| ------ | --------------------------------------------------------------- | ---------------------- |
| POST   | `/public/:slug/bookings`                                        | Signed-in customer     |
| GET    | `/me/bookings`, `/me/bookings/:id`                              | Customer               |
| POST   | `/me/bookings/:id/reschedule` · `/cancel`                       | Customer               |
| GET    | `/bookings` (calendar range), `/bookings/:id`                   | Members, scoped by F03 |
| POST   | `/bookings`, `/bookings/:id/reschedule`, `/cancel`, `/complete` | Per F03 matrix         |

## Acceptance criteria

- Concurrency test: 50 parallel creates for one slot → exactly 1 success. Runs in e2e.
- Two staff can both be booked at 10:00 (constraint is per staff).
- Back-to-back bookings (10:00–10:45, 10:45–11:30) both succeed; with a 15-min buffer the second fails.
- Expired hold doesn't block a new booking even if the nightly job hasn't run.
- Reschedule with stale `version` → 409; reschedule onto a taken slot → 409 and the original booking is unchanged.

## Implementation summary (v1)

### What was built

| Item                                                                 | Status | Where                                                                        | Notes                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------- | ------ | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Booking` data model                                                 | ✅     | `prisma/schema.prisma`, migrations `add_availability` (F06) + `add_bookings` | As specified, plus `customerAccountId` (copied from the customer, for `own_bookings`), `depositWaived`, `updatedAt`; `source` is the `BookingSource` enum. CHECKs: range, HELD needs `hold_expires_at`, `0 ≤ deposit ≤ price`.                                                                                                                                                              |
| `Customer` (tenant-scoped)                                           | ✅     | `customer` table, `repositories/customers.repository.ts`                     | F08's shape, unique `(tenant_id, customer_account_id)`, RLS `tenant_isolation`. Online: upserted from the account + `customer {name, phone?}`. Staff side: `customerId`, or a walk-in matched by email then phone.                                                                                                                                                                          |
| Exclusion constraint `booking_no_overlap`                            | ✅     | `add_bookings/migration.sql`                                                 | Exactly the spec's SQL. `booking_busy_idx` (F06) stays for availability reads.                                                                                                                                                                                                                                                                                                              |
| Release expired holds in the write transaction                       | ✅     | `BookingsRepository.expireOverlappingHolds()`                                | Before every insert or move.                                                                                                                                                                                                                                                                                                                                                                |
| 23P01 → 409 `SLOT_TAKEN`                                             | ✅     | `mapSlotTaken()` in `bookings.service.ts`                                    | Plus a retry of the whole transaction on deadlock/serialization failure (3 attempts).                                                                                                                                                                                                                                                                                                       |
| Comparison naive / `FOR UPDATE` / exclusion, load test               | ✅     | `scripts/perf/concurrency.ts`, `docs/perf/concurrency.md`                    | 50 parallel attempts × N rounds on a scratch schema. Naive double-books every round; `FOR UPDATE` and the constraint never do. Found that plain inserts into the constraint can deadlock (p95 42 s in one run), hence `ON CONFLICT DO NOTHING`.                                                                                                                                             |
| Create (customer): `POST /public/:slug/bookings` + `Idempotency-Key` | ✅     | `public-bookings.controller.ts`, `BookingsService.createOnline()`            | `@CustomerOnly() @Can.Anyone() @Idempotent({ required: true })`. Pre-check with the availability query → upsert customer → expire holds → insert → audit. HELD 10 min if deposit > 0, else CONFIRMED; returns the booking + `paymentRequired`. Without `staffId`, the first free calendar.                                                                                                  |
| Idempotency store                                                    | ✅     | `src/shared/idempotency/`                                                    | `@nestjs/idempotency` with `RedisIdempotencyStore` (Lua compare-and-set), scoped per account; passes the package's contract suite.                                                                                                                                                                                                                                                          |
| Create (staff side): `POST /bookings`                                | ✅     | `bookings.controller.ts`, `createByStaff()`                                  | Any member; Staff only on their own calendar (403). Any whole minute in working hours, now → +365 days. `waiveDeposit` (Receptionist and up) → CONFIRMED + `depositWaived`, audited. Optional `Idempotency-Key`.                                                                                                                                                                            |
| Reschedule (staff + customer)                                        | ✅     | `BookingsService.move()`                                                     | One `UPDATE … WHERE version = $v AND status IN (HELD, CONFIRMED)`: 0 rows → 409 `STALE_BOOKING`, 23P01 → `SLOT_TAKEN` (rolled back, unchanged). Same length, optional new `staffId`; the pre-check ignores the booking itself (`ignoreBookingId`, in the SQL and the TS reference). Customers: own CONFIRMED only, on the public grid, outside the cancellation window. Audit before/after. |
| Cancel (staff + customer)                                            | ✅     | `BookingsService.cancel()`                                                   | CANCELLED, `cancelledAt`, `cancelReason`, frees the slot in the same commit. Refund: ⏭️ F10.                                                                                                                                                                                                                                                                                                |
| Complete                                                             | ✅     | `BookingsService.complete()`, `BookingPolicy.complete`                       | Owner/Manager any; Staff and Receptionists own calendar; CONFIRMED and started (409 `BOOKING_NOT_STARTED`).                                                                                                                                                                                                                                                                                 |
| Waive deposit (F03 matrix)                                           | ✅     | `POST /bookings/:id/waive-deposit`                                           | `@UsePolicy(BookingPolicy, 'waive')`: a live HELD booking → CONFIRMED; lapsed → 409 `HOLD_EXPIRED`.                                                                                                                                                                                                                                                                                         |
| `GET /bookings` (calendar range), `GET /bookings/:id`                | ✅     | `bookings.controller.ts`                                                     | Overlapping `[from, to)`, ≤ 31 days (422 `INVALID_TIME_RANGE`), optional `staffId`; scoped by `BookingPolicy.scope()` → Prisma `where`.                                                                                                                                                                                                                                                     |
| `GET /me/bookings`, `/me/bookings/:id`, `/reschedule`, `/cancel`     | ✅     | `my-bookings.{controller,service}.ts`                                        | Read under RLS policy `own_bookings` (`runAsCustomer`, `app.account_id`); upcoming/past, keyset cursor on `(startAt, id)`; names read per business. Changes run in the booking's tenant.                                                                                                                                                                                                    |
| `BookingPolicy` (A1–A5)                                              | ✅     | `authorization/policies/booking.policy.ts`                                   | Pure, fixed-`now` unit tests. Tenant `cancellation_window_hours` (A4, default 24) and `staff_edit_past_hours` (A5, default 24), editable via `PATCH /tenants/current`.                                                                                                                                                                                                                      |
| Expired-hold cleanup job                                             | ✅     | `ExpiredHoldsService`, `MaintenanceJob.EXPIRE_HOLDS`                         | Every 5 minutes. Not needed for correctness: views use `effectiveStatus()` (lapsed HELD reads EXPIRED).                                                                                                                                                                                                                                                                                     |
| Outbox events (`booking.held`, `booking.rescheduled`, …)             | ⏭️     | —                                                                            | F13. Marked in the code where they go (same transaction).                                                                                                                                                                                                                                                                                                                                   |
| Reminders rescheduled                                                | ⏭️     | —                                                                            | F14/F15.                                                                                                                                                                                                                                                                                                                                                                                    |
| Refund policy on cancel                                              | ⏭️     | —                                                                            | F10 (deposits).                                                                                                                                                                                                                                                                                                                                                                             |

### Decisions that differ from the spec

- **Inserts use `INSERT … ON CONFLICT DO NOTHING`, not a plain insert that raises 23P01.** The load test showed that concurrent plain inserts into an exclusion constraint deadlock each other (each waits for the other's uncommitted row). Postgres breaks each cycle only after `deadlock_timeout`, and with 50 racers that reached 42 s. Speculative insertion avoids this. Reschedules (`UPDATE`) still get 23P01, and deadlocks there are retried.
- **Two 409 codes for "taken".** `SLOT_UNAVAILABLE` comes from the pre-check (never free, off-grid, outside notice/horizon/hours, or already booked when the request started). `SLOT_TAKEN` means the request lost the race at the constraint. In the 50-parallel test the 49 losers get a mix of both.
- **Members book off the public grid.** Staff-side creates and reschedules accept any whole minute inside working hours, from now to 365 days ahead (`STAFF_BOOKING_RULES`). Customers keep the tenant's step, notice and horizon.
- **`waiveDeposit` needs Receptionist or above**, on create too (F03's `waiveDeposit` roles), and there's a separate `POST /bookings/:id/waive-deposit` for online HELD bookings.
- **Receptionists complete only their own calendar's bookings.** The spec says "staff on own, managers on any". A Receptionist is below Manager, so they're treated like Staff here.
- **`customerAccountId` is denormalised onto `booking`** so the customer-side RLS policy is one indexed equality, with no join under RLS.
- **Customer reschedule/cancel go through `/me/bookings/:id/*`** only. The staff routes stay `@TenantScoped()`.

### New scripts, env vars and dependencies

- `npm run perf:concurrency` (`scripts/perf/concurrency.ts`).
- `perf:availability:seed` now creates 1,000 customers: bookings need a real `customer_id` since `add_bookings`.
- Dependency: `@nestjs/idempotency` ^1.0.0. No new env vars.
- Tenant columns: `cancellation_window_hours` (0–168, default 24) and `staff_edit_past_hours` (0–720, default 24).
- SQL function `app_current_account_id()` and `TenantPrismaService.runAsCustomer()`.
- Error codes: `SLOT_UNAVAILABLE`, `STALE_BOOKING`, `BOOKING_NOT_MODIFIABLE`, `CANCELLATION_WINDOW_PASSED`, `PAST_BOOKING_LOCKED`, `BOOKING_NOT_STARTED`, `HOLD_EXPIRED` (`SLOT_TAKEN` already existed).
- `prisma-errors.ts`: `isDeadlock()`, `isRetryableConflict()`.

### Tests

- Unit:
  - `booking.policy.spec.ts`: 20 tests, A1–A5 allow/deny with a fixed `now`, including two Staff of the same role.
  - The reference `ignoreBookingId` case.
  - `prisma-errors` deadlock/retry checks.
  - The maintenance processor running the hold sweep.
- E2E:
  - `test/bookings.e2e-spec.ts`: 27 tests.
  - `test/idempotency-store.e2e-spec.ts`: the package's 19-case store contract against Redis.
  - `availability` (fixtures now respect the FK and the constraint), `maintenance` (new schedule) and `tenancy` (new settings) updated.
- Final counts:
  - Unit: **270 passed** (37 files).
  - E2E: **217 passed** (18 files).
  - Format, lint, typecheck and build clean; no migration drift.

### Acceptance criteria

| Criterion                                                                     | Status | How verified                                                                                                                                                                   |
| ----------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 50 parallel creates for one slot → exactly 1 success, in e2e                  | ✅     | `bookings.e2e-spec.ts` "50 parallel requests…": 50 customers, one 201, 49 × 409, one occupying row. Also `docs/perf/concurrency.md` at the SQL level.                          |
| Two staff can both be booked at 10:00                                         | ✅     | e2e "two calendars can both be booked at 10:00; "anyone" fills them, then 409". The constraint is per `staff_id` (also the "database itself refuses overlaps" test).           |
| Back-to-back succeed; with a 15-min buffer the second fails                   | ✅     | e2e "back-to-back bookings fit; with a 15-min buffer the second one fails". `[)` ranges.                                                                                       |
| Expired hold doesn't block before the nightly job                             | ✅     | e2e "a lapsed hold does not block, even before the sweep runs": the old row becomes EXPIRED in the booking transaction.                                                        |
| Stale `version` → 409; reschedule onto a taken slot → 409, original unchanged | ✅     | e2e "a stale version is 409 STALE_BOOKING", "onto a taken slot: 409 and the booking is unchanged", "two concurrent reschedules with the same version: one wins, one is STALE". |
| (F03) Two Staff, same role: own booking 200, other's 404                      | ✅     | e2e "two Staff, same role…" + policy unit test.                                                                                                                                |
| (F03) Customer cancellation window                                            | ✅     | e2e "cancel: allowed outside the cancellation window, 403 inside it".                                                                                                          |

### Follow-ups for later features

- **F08:**
  - Customer search and history on `customer`.
  - `/bookings/history` keyset (reuse the `/me/bookings` cursor).
  - A9 field-level contact rules in `staffBookingView`. Today every member who can see a booking may see its contact fields.
- **F10:**
  - Paying the deposit moves HELD → CONFIRMED.
  - Refund on cancel per the tenant policy.
  - `PaymentPolicy`.
- **F13:** outbox events at the marked points in `BookingsService`.
- **F14/F15:** confirmation emails, and reminders that move on reschedule.
- **F17:** push calendar changes.
- "Anyone" bookings pick the first free calendar. If two customers race for it, the loser gets `SLOT_TAKEN` even when another calendar is still free. A savepoint retry on the next calendar would fix that.
- `NO_SHOW` has no endpoint yet.
