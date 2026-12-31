# Concurrency: how bookings avoid double booking (F07)

**Question:** 50 customers click the same 10:00 slot on the same calendar in the same millisecond. How many bookings get in?

**Script:** `npm run perf:concurrency [-- --parallel 50 --rounds 20]` (`scripts/perf/concurrency.ts`). Each round checks out 50 connections, then fires 50 simultaneous "book staff X 04:30–05:15" attempts. It uses a scratch schema (`perf_lab`) that is dropped at the end, so app tables are untouched. Measured on the local Docker Postgres 17 (Apple Silicon), 2026-12-06.

## Strategies

| Strategy                    | What it does                                                                                                                                    |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| **naive**                   | `SELECT` overlapping rows; `INSERT` if there are none. No lock: under READ COMMITTED every transaction sees "free" before anyone has committed. |
| **for-update**              | `SELECT 1 FROM staff WHERE id = $1 FOR UPDATE`, then check and insert. Every attempt on the calendar queues behind one row lock.                |
| **exclusion**               | Plain `INSERT` into a table with `EXCLUDE USING gist (staff_id WITH =, tstzrange(start_at, end_at, '[)') WITH &&)`. A conflict raises 23P01.    |
| **exclusion + on conflict** | The same constraint, `INSERT … ON CONFLICT DO NOTHING RETURNING id`: no row back means the slot was taken. **This is what the app does.**       |

## Results

50 parallel attempts × 10 rounds:

| Strategy                | Inserts / round | Double-booked rounds | Deadlocks | Attempt p50 | Attempt p95 | Round p50 |
| ----------------------- | --------------- | -------------------- | --------- | ----------- | ----------- | --------- |
| naive                   | 44–50           | **10 / 10**          | 0         | 9.3 ms      | 24.3 ms     | 10.5 ms   |
| for-update              | 1               | 0 / 10               | 0         | 24.3 ms     | 45.1 ms     | 44.6 ms   |
| exclusion               | 1               | 0 / 10               | 0         | 5.1 ms      | 7.2 ms      | 6.4 ms    |
| exclusion + on conflict | 1               | 0 / 10               | 0         | 4.0 ms      | 7.7 ms      | 4.9 ms    |

Re-run on 2026-12-24 (50 × 10): naive double-booked 10 / 10 rounds, the other three 0 / 10, no deadlocks; exclusion + on conflict p95 7.3 ms.

An earlier run of 5 rounds showed the risk in plain inserts:

| Strategy                | Inserts / round | Double-booked rounds | Deadlocks | Attempt p50 | Attempt p95   | Round p50 |
| ----------------------- | --------------- | -------------------- | --------- | ----------- | ------------- | --------- |
| exclusion               | 1               | 0 / 5                | **98**    | 12.8 ms     | **42 129 ms** | 14.8 ms   |
| exclusion + on conflict | 1               | 0 / 5                | 0         | 2.7 ms      | 6.0 ms        | 3.3 ms    |

## What this shows

- **Check-then-insert is broken.** Almost every attempt "wins". Under READ COMMITTED a `SELECT` can't see rows that other transactions haven't committed, so the check passes for all of them. No isolation trick in application code fixes this without a lock.
- **`FOR UPDATE` is correct but serialises.** Exactly one booking gets in. The other 49 wait in line on the staff row, so round time grows with contention (about 45 ms for 50 attempts, roughly 1 ms per waiter). Every write path must also remember to take the lock: one forgotten path brings double bookings back.
- **The exclusion constraint is correct with no application lock.** The database refuses the overlap whatever code path wrote it. This includes reschedules, admin scripts and future features. It is the production mechanism (`booking_no_overlap`).
- **Plain inserts into an exclusion constraint can deadlock.** Transaction A inserts its row and finds B's uncommitted conflicting row, so it waits for B. B is waiting for A. Postgres only finds the cycle after `deadlock_timeout` (1 s) and aborts one transaction with `40P01`. With 50 attempts the cycles chain together: some attempts took **42 s**. It doesn't happen every round; the 10-round run had none. When it does happen it is catastrophic for latency. Unique indexes don't have this problem because they use special ordering. `INSERT … ON CONFLICT` gets the same treatment through _speculative insertion_: a conflicting concurrent insert backs off and re-checks instead of waiting. The result: no deadlocks, the lowest latency, and exactly one row.

## What the app does

- `BookingsRepository.insertIfFree()` writes the booking with `INSERT … ON CONFLICT DO NOTHING`. No row back means 409 `SLOT_TAKEN`.
- A reschedule is a single `UPDATE … WHERE version = $v`, and `UPDATE` has no `ON CONFLICT`. An overlap raises 23P01, which becomes `SLOT_TAKEN`; the transaction rolls back and the booking is unchanged. Two concurrent reschedules onto the same time can still deadlock. `mapSlotTaken()` retries the whole transaction on `40P01` or `40001`, up to 3 attempts, then answers `SLOT_TAKEN`.
- Before the write, the same transaction runs the availability query for the exact start (`SLOT_UNAVAILABLE` gives a clear error for times that were never free). It also marks overlapping lapsed holds `EXPIRED`, because the constraint's `WHERE` can't use `now()`.
- E2E: `test/bookings.e2e-spec.ts` fires 50 parallel API requests for one slot from 50 customers. It expects exactly one 201 and 49 409s. Requests that lost at the constraint get `SLOT_TAKEN`; those that arrived after the winner committed get `SLOT_UNAVAILABLE`.
