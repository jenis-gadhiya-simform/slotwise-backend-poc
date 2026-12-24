# F06 — Availability (Free-Slot Search)

**Phase:** 1 · **Modules:** 1.6 SQL, 1.12 Time · **Depends on:** F05

**Status:** ✅ Completed — **v1** (2026-12-24) · [Implementation summary](#implementation-summary-v1)

## Goal

Answer "which start times can I book _Haircut (45 min)_ with _any/specific staff_ between dates X and Y?" quickly and correctly.

**Free time = working hours − holidays − time off − active bookings (HELD with unexpired hold, CONFIRMED) − buffers.**

## API

```
GET /public/:slug/availability?serviceId=…&from=2026-11-30T18:30:00Z&to=2026-12-07T18:30:00Z&staffId=…(optional)
```

- `from`/`to` are **UTC instants**; the frontend computes them from the local days the user is viewing. Max range 31 days. There is no timezone parameter.
- Response is a flat, sorted list of slots, each with `startsAt` (UTC ISO with `Z`) and `staffId`. The frontend groups them by local day.
- Slot granularity: every 15 min (tenant setting), stepping from the start of each working-hours window, so slots line up with the hours the owner entered.
- Minimum notice (e.g. 2 h) and maximum horizon (e.g. 90 days) from tenant settings.

## Approach

Do the interval math **in PostgreSQL** with range types — this is the SQL learning goal.

1. **Expand working hours** into UTC `tstzrange`s for the window: `generate_series` over the UTC dates in range (plus the day before, for rows that run past midnight), keep rows whose `weekday` matches, then `tstzrange(d + start_time, d + start_time + duration_min * interval '1 minute')`. All UTC; no `AT TIME ZONE`.
2. **Remove holidays**: subtract `tstzrange(starts_at, ends_at)` of overlapping holidays, the same way as time off.
3. **Subtract busy intervals**: time off + bookings (with `buffer_after` added: `tstzrange(start_at, end_at + buffer)`). PostgreSQL 14+ has **multiranges**: `range_agg(work) - range_agg(busy)` gives free `tstzmultirange` per staff.
4. **Cut into slots**: `generate_series(lower, upper - duration, '15 min')` per free range, keeping slots where `[s, s+duration+buffer)` fits.

Write it as one raw query (`prisma.$queryRaw` / TypedSQL) in `AvailabilityRepository`. Keep a pure-TypeScript reference implementation for unit tests and compare both on random fixtures (property test).

## Indexes (verify with `EXPLAIN (ANALYZE, BUFFERS)`)

```sql
-- bookings that occupy time, searched by staff + time window
CREATE INDEX booking_busy_idx ON booking USING gist (tenant_id, staff_id, tstzrange(start_at, end_at, '[)'))
  WHERE status IN ('HELD', 'CONFIRMED');           -- needs btree_gist; doubles as the exclusion constraint in F07
CREATE INDEX time_off_staff_range_idx ON time_off USING gist (tenant_id, staff_id, tstzrange(starts_at, ends_at, '[)'));
-- working_hours (tenant_id, staff_id, weekday) btree; holiday (tenant_id, date) unique
```

Deliverable: `docs/perf/availability-explain.md` with the plan before and after indexes on a seeded dataset (e.g. 50 staff, 200k bookings), and the p95 latency.

## Edge cases

- Service not offered by the requested staff → 404.
- Inactive staff/service excluded.
- Holds whose `hold_expires_at < now()` count as free even before the cleanup job runs.
- A working-hours row that runs past UTC midnight gives continuous slots across the date change.

## Acceptance criteria

- Property test: SQL result == TS reference for 500 random schedules.
- Fixtures with UTC-midnight-crossing hours and 18:30Z-bounded holidays produce the expected slot lists.
- `EXPLAIN` shows index scans on booking/time_off, no seq scan on booking at 200k rows.
- p95 < 100 ms uncached for 1 staff × 7 days on the seed dataset (F16 adds caching).

## Implementation summary (v1)

### What was built

| Item                                                                                                                              | Status       | Where                                                                                                                      | Notes                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /public/:slug/availability?serviceId&from&to[&staffId]`                                                                      | ✅           | `src/modules/availability/availability.{controller,service,schemas}.ts`                                                    | `@Public()`. Returns `{ items: [{ startsAt, staffId }] }`, sorted by start then staff id; `startsAt` is UTC ISO with `Z`. No timezone parameter.                                                                                                                                                                         |
| `from`/`to` UTC instants, max 31 days                                                                                             | ✅           | `availability.schemas.ts`, `assertSearchRange()`                                                                           | Missing `Z` / offsets → 400; `to ≤ from` or > 31 days → 422 `INVALID_TIME_RANGE` (like F05).                                                                                                                                                                                                                             |
| Slot step (tenant setting, default 15), stepping from each working-hours window                                                   | ✅           | `tenant.slot_step_min`; `availabilitySql()`                                                                                | Steps from the start of each **merged** working range (touching rows join), so slots stay on the owner's grid even after a booking that ends off it.                                                                                                                                                                     |
| Minimum notice (default 2 h) and horizon (default 90 days)                                                                        | ✅           | `tenant.min_notice_min`, `tenant.max_horizon_days`; `slotStartBounds()`                                                    | Start must lie in `[max(from, now + notice), min(to, now + horizon))`. Settings editable by Owner/Manager via `PATCH /tenants/current` (audited), CHECK constraints in the DB.                                                                                                                                           |
| Interval maths in PostgreSQL with range types                                                                                     | ✅           | `repositories/availability.repository.ts` `availabilitySql()`                                                              | One query: expand working hours with `generate_series` over UTC days (incl. the day before), clip to validity, `range_agg` → `tstzmultirange`; busy = holidays + time off + occupying bookings; `work - busy`; `generate_series` slots kept when `free @> tstzrange(s, s + need)`. No `AT TIME ZONE` (sessions are UTC). |
| Free time = hours − holidays − time off − active bookings − buffers                                                               | ✅           | same                                                                                                                       | Active = CONFIRMED, or HELD with `hold_expires_at > now`. A slot needs `duration + buffer` free; `booking.end_at` already includes the buffer (F07 data model).                                                                                                                                                          |
| Pure-TS reference + property test                                                                                                 | ✅           | `availability.reference.ts`; `test/availability.e2e-spec.ts`                                                               | Seeded generator (mulberry32), 500 random schedules: random calendars (active / offering), working hours with odd starts, validity, overlaps and midnight crossings, time off, holidays, bookings in every status with holds around `now`, random step/notice/horizon/window. SQL == TS on all 500.                      |
| `booking_busy_idx`, `time_off_staff_range_idx`                                                                                    | ✅ (changed) | migrations `20261224134500_add_availability`, `20261224135200_availability_leakproof_indexes`                              | GiST over **scalar** columns (see decisions). `working_hours (tenant_id, staff_id, weekday)` btree from F05.                                                                                                                                                                                                             |
| `GET /public/:slug/services` (F05's "public read via F06")                                                                        | ✅           | `availability/public-services.controller.ts`, `AvailabilityRepository.listPublicServices()`                                | Active services offered by at least one active calendar, by name, with `staffIds`; buffers stay internal. Lets the booking page offer a service and "anyone" or a person.                                                                                                                                                |
| Booking page UI (frontend)                                                                                                        | ✅           | `slotwise-frontend`: `routes/b/$slug.tsx`, `features/availability/`, `features/business/components/booking-rules-card.tsx` | Service → person (or anyone) → a week of free times grouped by local day; the URL keeps `?service&staff&from`. Booking rules card in Business settings. "Book this time" stays disabled until F07.                                                                                                                       |
| `docs/perf/availability-explain.md`                                                                                               | ✅           | `docs/perf/`, `scripts/perf/`                                                                                              | 50 staff, 210,500 bookings; plans before/after; p95.                                                                                                                                                                                                                                                                     |
| Edge cases: staff doesn't offer service → 404; inactive staff/service excluded; expired holds free; past-midnight rows continuous | ✅           | service + SQL                                                                                                              | Requested inactive calendar → 404; without `staffId`, inactive calendars are skipped. Unknown/suspended business → 404.                                                                                                                                                                                                  |

### Decisions that differ from the spec

- **The `booking` table is created here**, with F07's data model (enums `BookingStatus`, `BookingSource`; CHECKs `end_at > start_at`, `hold_expires_at` required when HELD, `0 ≤ deposit ≤ price`; RLS). Availability must subtract bookings and the perf deliverable needs 200k of them. No booking endpoints yet; `customer_id` has no FK until the Customer model exists. F07 adds the exclusion constraint and the flows.
- **Indexes over scalar columns instead of `tstzrange(...)`.** Under row-level security PostgreSQL only uses leakproof operators as index conditions, and range `&&` isn't leakproof. As the app role, the spec's `gist (tenant_id, staff_id, tstzrange(start_at, end_at))` was used only for `(tenant_id, staff_id)` and the range was a filter (902 rows read for 47). Now: `gist (tenant_id, staff_id, start_at, end_at) WHERE status IN ('HELD','CONFIRMED')`, with the query asking `start_at < $end AND end_at > $start`; same for time off. Details in `docs/perf/availability-explain.md`. The first migration keeps the spec's indexes and the second replaces them, so the history shows the change.
- **`time_off_staff_range_idx` is partial** (`WHERE ends_at > starts_at`, always true by CHECK) because Prisma can't express GiST over uuid/timestamptz and would otherwise report drift. The query repeats the predicate.
- **No holiday GiST index:** holidays are few per business; the F05 btree `(tenant_id, starts_at)` serves them (the spec's `holiday (tenant_id, date)` predates F05's range holidays).
- **Busy bookings use `[start_at, end_at)`**, not `end_at + buffer`: F07 defines `end_at` as start + duration + buffer.
- **Slots must start in the window; they may end after `to`** (a 23:45 local start still shows on its day).
- **The step anchors on merged working ranges.** Two touching rows (09:00–13:00, 13:00–17:00) form one range stepped from 09:00; a row that starts off-grid next to another inherits the first one's grid.
- **Response is `{ items: [...] }`** like other lists, rather than a bare array.
- **Range errors are 422** (`INVALID_TIME_RANGE`), format errors 400, as in F05.
- **Window and busy lookups aren't CTE joins.** CTEs hid the constants from the planner (70 ms, all tenant bookings read); the window is inlined as parameters and busy time is read per calendar in a correlated `LATERAL`.

### New scripts, env vars and dependencies

- Migrations `20261224134500_add_availability` (tenant settings, `booking` + enums, CHECKs, `btree_gist`, indexes, RLS) and `20261224135200_availability_leakproof_indexes`.
- Tenant columns `slot_step_min` (5–120, default 15), `min_notice_min` (0–10080, default 120), `max_horizon_days` (1–365, default 90); in `GET/PATCH /tenants/current`.
- `npm run perf:availability:seed`, `npm run perf:availability` (`scripts/perf/`); `scripts/` is now linted, formatted and typechecked.
- PostgreSQL extension `btree_gist` (trusted, no superuser needed). No new env vars or npm dependencies.

### Tests

- Unit: `availability.reference.spec.ts` (10): stepping and buffer, midnight crossing (incl. searching from Monday into Sunday's row), 18:30Z holiday, bookings/holds/time off, off-grid booking end, notice and horizon, validity clipping, multi-calendar sort, empty window.
- E2E: `test/availability.e2e-spec.ts` (11): slots on one calendar, all calendars + inactive excluded, UTC-midnight crossing, 18:30Z holiday, bookings/holds/time off, notice + horizon from settings, 404s (business, suspended, service, inactive service, staff not offering, inactive staff), cross-tenant ids, window validation, and the **500-schedule property test**. The public services endpoint: active + offered-by-an-active-calendar only, `staffIds`, pausing a calendar, unknown slug. `test/tenancy.e2e-spec.ts`: booking settings update, audit and limits.
- Final counts: **unit 247 passed** (36 files), **e2e 170 passed** (16 files). Format, lint, typecheck, build clean; `prisma migrate diff` shows no drift.

### Acceptance criteria

| Criterion                                                                                             | Status | How verified                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Property test: SQL result == TS reference for 500 random schedules                                    | ✅     | `test/availability.e2e-spec.ts` "agrees on 500 random schedules" (~40% of schedules have slots; guarded so the generator can't go all-empty)                                                                                                                  |
| Fixtures with UTC-midnight-crossing hours and 18:30Z-bounded holidays produce the expected slot lists | ✅     | Unit (reference) and e2e (HTTP, SQL) fixtures with exact lists                                                                                                                                                                                                |
| `EXPLAIN` shows index scans on booking/time_off, no seq scan on booking at 200k rows                  | ✅     | `docs/perf/availability-explain.md`: `Bitmap Index Scan on booking_busy_idx` (4 index conditions, 48 rows) and `Index Only Scan using time_off_staff_range_idx`, as the app role under RLS; without the indexes, `Seq Scan on booking` (210,453 rows removed) |
| p95 < 100 ms uncached for 1 staff × 7 days on the seed dataset                                        | ✅     | SQL p95 3.3 ms (300 runs), HTTP p95 9.8 ms (45 runs); 50 calendars × 7 days p95 44.7 ms                                                                                                                                                                       |

### Follow-ups for later features

- **F07:** add the exclusion constraint (`EXCLUDE USING gist (staff_id WITH =, tstzrange(start_at, end_at, '[)') WITH &&) WHERE status IN ('HELD','CONFIRMED')`, its own index); the customer FK; reuse `AvailabilityRepository` (exported) for the "slot is valid" pre-check; write overlap predicates as `start < $end AND end > $start` so they stay index conditions under RLS. `409 CONFLICTS_WITH_BOOKINGS` for F05 time off/holidays can query `booking_busy_idx` the same way.
- **F15:** marking past CONFIRMED bookings COMPLETED keeps the partial index small (today every past unmarked CONFIRMED stays in it).
- **F16:** cache by (tenant, service, staff, window); invalidate on working hours, staff services, time off, holidays, service duration/buffer, tenant settings and bookings.
