# Availability search: plans and latency (F06)

How `GET /public/:slug/availability` performs on a large calendar, what the
indexes do, and two traps found on the way. Reproduce with:

```bash
npm run perf:availability:seed     # replaces business "perf-salon" in the dev database
npm run perf:availability          # EXPLAIN before/after + SQL latency
npm run perf:availability -- --runs 45 --base-url http://localhost:3000   # + HTTP (keep under THROTTLE_LIMIT/min)
```

## Setup

- PostgreSQL 17.12 (docker compose, Apple silicon laptop), warm cache, run on 2026-12-05.
- Dataset (`scripts/perf/availability-seed.ts`): one business, **50 calendars**, one 45 + 15 min
  service, Mon–Sat 03:30–13:30 UTC, 1,000 time-off days, 8 holidays (18:30Z → 18:30Z) and
  **210,500 bookings** (hourly, 400 days back to 90 days ahead; ~45k HELD/CONFIRMED, the rest
  COMPLETED / CANCELLED / NO_SHOW / EXPIRED).
- Query: the production SQL (`availabilitySql()` in
  `src/modules/availability/repositories/availability.repository.ts`), run **as `slotwise_app`
  under row-level security** with `app.tenant_id` set, like the API. 1 calendar × one IST week
  (`2026-12-13T18:30Z → 2026-12-20T18:30Z`).

## Results

| Measurement (uncached)                | p50     | p95        | max     |
| ------------------------------------- | ------- | ---------- | ------- |
| SQL, 1 calendar × 7 days (300 runs)   | 2.7 ms  | **3.3 ms** | 5.1 ms  |
| SQL, 50 calendars × 7 days (300 runs) | 41.7 ms | 44.7 ms    | 99.6 ms |
| HTTP, 1 calendar × 7 days (45 runs)   | 5.5 ms  | **9.8 ms** | 88.4 ms |

Re-run on 2026-12-24 (same dataset, 45 runs each): SQL p95 **4.4 ms** for 1 calendar and 66.3 ms
for 50 calendars; HTTP p95 **15.9 ms**. Single plan: 45.0 ms → 1.4 ms with the indexes.

Target: p95 < 100 ms for 1 calendar × 7 days. ✅ (The HTTP max is the first, cold request.)

The single plan: **23.8 ms → 1.1 ms**; booking reads go from a sequential scan over 210,500
rows (8,958 buffers) to an index scan returning 48 rows (13 buffers).

## Indexes

```sql
-- Bookings that occupy time, by calendar + window (btree_gist).
CREATE INDEX booking_busy_idx ON booking
  USING gist (tenant_id, staff_id, start_at, end_at) WHERE status IN ('HELD', 'CONFIRMED');
-- Time off by calendar + window. Partial only so Prisma (which can't express GiST over
-- uuid/timestamptz) ignores it; the predicate always holds (CHECK ends_at > starts_at).
CREATE INDEX time_off_staff_range_idx ON time_off
  USING gist (tenant_id, staff_id, starts_at, ends_at) WHERE ends_at > starts_at;
-- From F05: working_hours (tenant_id, staff_id, weekday), holiday (tenant_id, starts_at).
```

The query asks `start_at < $windowEnd AND end_at > $windowStart` (the same as `[)` overlap,
since `end > start`), and GiST over the scalar columns uses all four as index conditions.

## Trap 1: CTEs hide the constants

The first version kept the window and calendars in CTEs (`bounds`, `cal`) and joined busy rows
to them. The planner could not treat the window as a constant or push `staff_id` into an
index, so it hash-joined **every booking of the tenant**:

```
Index Scan using booking_tenant_id_customer_id_start_at_idx on booking b (actual time=0.010..67.170 rows=43850 loops=1)
Execution Time: 70.707 ms        -- p95 71 ms (1 calendar), 3.2 s (50 calendars)
```

Fix: the window is plain parameters, and busy time is read per calendar in a correlated
`CROSS JOIN LATERAL`, so each calendar gets its own parameterised index scan.

## Trap 2: row-level security and leakproof operators

The spec's index is `gist (tenant_id, staff_id, tstzrange(start_at, end_at, '[)'))` with
`tstzrange(...) && window` in the query. As a superuser it is perfect. As the app role:

```
Bitmap Heap Scan on booking b (actual time=0.240..0.355 rows=47 loops=1)
  Filter: (tstzrange(start_at, end_at, '[)'::text) && '["2026-12-13 18:30:00+00","2026-12-20 19:30:00+00")'::tstzrange) ...
  Rows Removed by Filter: 855
  ->  Bitmap Index Scan on booking_busy_idx (actual time=0.099..0.099 rows=902 loops=1)
        Index Cond: ((tenant_id = '…'::uuid) AND (staff_id = cal_1.staff_id))
```

With RLS on, PostgreSQL evaluates only **leakproof** operators before the policy
(`tenant_id = app_current_tenant_id()`), and only those can become index conditions.
`uuid =` and `timestamptz < / >` are leakproof; `range_overlaps` (`&&`) is not
(`SELECT proname, proleakproof FROM pg_proc WHERE proname IN ('range_overlaps', 'timestamptz_lt')`).
So the range column was ignored and every occupying booking of the calendar, past and future,
was read and filtered. Marking `range_overlaps` LEAKPROOF needs a superuser (not available on
managed databases), so migration `20261224135200_availability_leakproof_indexes` replaces the
expression indexes with GiST over the scalar columns, and the query uses `<` / `>`.

F07's exclusion constraint (`EXCLUDE USING gist (staff_id WITH =, tstzrange(...) WITH &&)`) is
unaffected: constraint checks don't go through RLS.

## Before: no GiST indexes

Indexes dropped inside a transaction that rolls back (`scripts/perf/availability-explain.ts`).
`Seq Scan on booking`, 210,453 rows removed.

```
Sort (actual time=23.470..23.478 rows=22 loops=1)
  Sort Key: g.s, cal.staff_id
  Sort Method: quicksort  Memory: 26kB
  Buffers: shared hit=8475 read=497
  CTE cal
    ->  Result (actual time=0.027..0.030 rows=1 loops=1)
          One-Time Filter: ((NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid)
          Buffers: shared hit=3
          ->  Nested Loop (actual time=0.024..0.026 rows=1 loops=1)
                Buffers: shared hit=3
                ->  Seq Scan on staff st (actual time=0.012..0.013 rows=1 loops=1)
                      Filter: (active AND (tenant_id = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid) AND (id = '00135aeb-d68b-4b43-84d6-a76edfc15847'::uuid))
                      Rows Removed by Filter: 49
                      Buffers: shared hit=2
                ->  Seq Scan on staff_service ss (actual time=0.011..0.011 rows=1 loops=1)
                      Filter: ((tenant_id = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid) AND (staff_id = '00135aeb-d68b-4b43-84d6-a76edfc15847'::uuid) AND (service_id = '8c0668b2-bb40-4ba7-9ac6-001df1e01951'::uuid))
                      Rows Removed by Filter: 45
                      Buffers: shared hit=1
  ->  Nested Loop (actual time=23.050..23.446 rows=22 loops=1)
        Join Filter: (((range_agg((tstzrange((g_1.d + (wh.start_time)::interval), ((g_1.d + (wh.start_time)::interval) + ((wh.duration_min)::double precision * '00:01:00'::interval)), '[)'::text) * tstzrange(wh.valid_from, wh.valid_to, '[)'::text)))) - COALESCE((range_agg((tstzrange(h.starts_at, h.ends_at, '[)'::text)))), '{}'::tstzmultirange)) @> tstzrange(g.s, (g.s + '01:00:00'::interval), '[)'::text))
        Rows Removed by Join Filter: 200
        Buffers: shared hit=8472 read=497
        ->  Nested Loop (actual time=22.836..22.844 rows=6 loops=1)
              Buffers: shared hit=8472 read=497
              ->  Nested Loop Left Join (actual time=22.820..22.827 rows=1 loops=1)
                    Join Filter: (cal_1.staff_id = cal.staff_id)
                    Buffers: shared hit=8472 read=497
                    ->  GroupAggregate (actual time=0.198..0.201 rows=1 loops=1)
                          Group Key: cal.staff_id
                          Buffers: shared hit=6
                          ->  Sort (actual time=0.178..0.181 rows=6 loops=1)
                                Sort Key: cal.staff_id
                                Sort Method: quicksort  Memory: 25kB
                                Buffers: shared hit=6
                                ->  Result (actual time=0.155..0.167 rows=6 loops=1)
                                      One-Time Filter: ((NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid)
                                      Buffers: shared hit=6
                                      ->  Hash Join (actual time=0.149..0.160 rows=6 loops=1)
                                            Hash Cond: (EXTRACT(isodow FROM g_1.d) = (wh.weekday)::numeric)
                                            Join Filter: ((NOT isempty((tstzrange((g_1.d + (wh.start_time)::interval), ((g_1.d + (wh.start_time)::interval) + ((wh.duration_min)::double precision * '00:01:00'::interval)), '[)'::text) * tstzrange(wh.valid_from, wh.valid_to, '[)'::text)))) AND ((tstzrange((g_1.d + (wh.start_time)::interval), ((g_1.d + (wh.start_time)::interval) + ((wh.duration_min)::double precision * '00:01:00'::interval)), '[)'::text) * tstzrange(wh.valid_from, wh.valid_to, '[)'::text)) && '["2026-12-13 18:30:00+00","2026-12-20 19:30:00+00")'::tstzrange))
                                            Rows Removed by Join Filter: 1
                                            Buffers: shared hit=6
                                            ->  Function Scan on generate_series g_1 (actual time=0.032..0.033 rows=9 loops=1)
                                            ->  Hash (actual time=0.084..0.086 rows=6 loops=1)
                                                  Buckets: 1024  Batches: 1  Memory Usage: 9kB
                                                  Buffers: shared hit=6
                                                  ->  Nested Loop (actual time=0.053..0.058 rows=6 loops=1)
                                                        Buffers: shared hit=6
                                                        ->  CTE Scan on cal (actual time=0.028..0.030 rows=1 loops=1)
                                                              Buffers: shared hit=3
                                                        ->  Bitmap Heap Scan on working_hours wh (actual time=0.023..0.024 rows=6 loops=1)
                                                              Recheck Cond: ((tenant_id = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid) AND (staff_id = cal.staff_id))
                                                              Heap Blocks: exact=1
                                                              Buffers: shared hit=3
                                                              ->  Bitmap Index Scan on working_hours_tenant_id_staff_id_weekday_idx (actual time=0.014..0.014 rows=6 loops=1)
                                                                    Index Cond: ((tenant_id = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid) AND (staff_id = cal.staff_id))
                                                                    Buffers: shared hit=2
                    ->  GroupAggregate (actual time=22.621..22.623 rows=1 loops=1)
                          Group Key: cal_1.staff_id
                          Buffers: shared hit=8466 read=497
                          ->  Sort (actual time=22.601..22.605 rows=47 loops=1)
                                Sort Key: cal_1.staff_id
                                Sort Method: quicksort  Memory: 27kB
                                Buffers: shared hit=8466 read=497
                                ->  Nested Loop (actual time=16.966..22.581 rows=47 loops=1)
                                      Buffers: shared hit=8466 read=497
                                      ->  CTE Scan on cal cal_1 (actual time=0.000..0.002 rows=1 loops=1)
                                      ->  Append (actual time=16.964..22.572 rows=47 loops=1)
                                            Buffers: shared hit=8466 read=497
                                            ->  Result (actual time=0.015..0.015 rows=0 loops=1)
                                                  One-Time Filter: ((NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid)
                                                  Buffers: shared hit=2
                                                  ->  Index Scan using holiday_tenant_id_starts_at_idx on holiday h (actual time=0.013..0.013 rows=0 loops=1)
                                                        Index Cond: ((tenant_id = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid) AND (starts_at < '2026-12-20 19:30:00+00'::timestamp with time zone))
                                                        Filter: (ends_at > '2026-12-13 18:30:00+00'::timestamp with time zone)
                                                        Rows Removed by Filter: 6
                                                        Buffers: shared hit=2
                                            ->  Result (actual time=0.027..0.027 rows=0 loops=1)
                                                  One-Time Filter: ((NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid)
                                                  Buffers: shared hit=3
                                                  ->  Bitmap Heap Scan on time_off t (actual time=0.025..0.025 rows=0 loops=1)
                                                        Recheck Cond: ((tenant_id = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid) AND (staff_id = cal_1.staff_id) AND (starts_at < '2026-12-20 19:30:00+00'::timestamp with time zone))
                                                        Filter: ((ends_at > '2026-12-13 18:30:00+00'::timestamp with time zone) AND (ends_at > starts_at))
                                                        Rows Removed by Filter: 15
                                                        Heap Blocks: exact=1
                                                        Buffers: shared hit=3
                                                        ->  Bitmap Index Scan on time_off_tenant_id_staff_id_starts_at_idx (actual time=0.007..0.008 rows=15 loops=1)
                                                              Index Cond: ((tenant_id = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid) AND (staff_id = cal_1.staff_id) AND (starts_at < '2026-12-20 19:30:00+00'::timestamp with time zone))
                                                              Buffers: shared hit=2
                                            ->  Result (actual time=16.921..22.523 rows=47 loops=1)
                                                  One-Time Filter: ((NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid)
                                                  Buffers: shared hit=8461 read=497
                                                  ->  Seq Scan on booking b (actual time=16.915..22.508 rows=47 loops=1)
                                                        Filter: ((start_at < '2026-12-20 19:30:00+00'::timestamp with time zone) AND (end_at > '2026-12-13 18:30:00+00'::timestamp with time zone) AND (tenant_id = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid) AND (staff_id = cal_1.staff_id) AND (status = ANY ('{HELD,CONFIRMED}'::booking_status[])) AND ((status = 'CONFIRMED'::booking_status) OR (hold_expires_at > '2026-12-05 06:19:39.432+00'::timestamp with time zone)))
                                                        Rows Removed by Filter: 210453
                                                        Buffers: shared hit=8461 read=497
              ->  Function Scan on unnest wr (actual time=0.014..0.014 rows=6 loops=1)
        ->  Function Scan on generate_series g (actual time=0.003..0.006 rows=37 loops=6)
              Filter: ((s >= '2026-12-13 18:30:00+00'::timestamp with time zone) AND (s < '2026-12-20 18:30:00+00'::timestamp with time zone))
Planning:
  Buffers: shared hit=607
Planning Time: 4.312 ms
Execution Time: 23.814 ms
```

## After

`Bitmap Index Scan on booking_busy_idx` with all four index conditions (48 rows), and
`Index Only Scan using time_off_staff_range_idx`.

```
Sort (actual time=0.942..0.949 rows=22 loops=1)
  Sort Key: g.s, cal.staff_id
  Sort Method: quicksort  Memory: 26kB
  Buffers: shared hit=23
  CTE cal
    ->  Result (actual time=0.017..0.018 rows=1 loops=1)
          One-Time Filter: ((NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid)
          Buffers: shared hit=3
          ->  Nested Loop (actual time=0.016..0.017 rows=1 loops=1)
                Buffers: shared hit=3
                ->  Seq Scan on staff st (actual time=0.010..0.011 rows=1 loops=1)
                      Filter: (active AND (tenant_id = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid) AND (id = '00135aeb-d68b-4b43-84d6-a76edfc15847'::uuid))
                      Rows Removed by Filter: 49
                      Buffers: shared hit=2
                ->  Seq Scan on staff_service ss (actual time=0.005..0.005 rows=1 loops=1)
                      Filter: ((tenant_id = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid) AND (staff_id = '00135aeb-d68b-4b43-84d6-a76edfc15847'::uuid) AND (service_id = '8c0668b2-bb40-4ba7-9ac6-001df1e01951'::uuid))
                      Rows Removed by Filter: 45
                      Buffers: shared hit=1
  ->  Nested Loop (actual time=0.471..0.936 rows=22 loops=1)
        Join Filter: (((range_agg((tstzrange((g_1.d + (wh.start_time)::interval), ((g_1.d + (wh.start_time)::interval) + ((wh.duration_min)::double precision * '00:01:00'::interval)), '[)'::text) * tstzrange(wh.valid_from, wh.valid_to, '[)'::text)))) - COALESCE((range_agg((tstzrange(h.starts_at, h.ends_at, '[)'::text)))), '{}'::tstzmultirange)) @> tstzrange(g.s, (g.s + '01:00:00'::interval), '[)'::text))
        Rows Removed by Join Filter: 200
        Buffers: shared hit=23
        ->  Nested Loop (actual time=0.252..0.258 rows=6 loops=1)
              Buffers: shared hit=23
              ->  Nested Loop Left Join (actual time=0.246..0.250 rows=1 loops=1)
                    Join Filter: (cal_1.staff_id = cal.staff_id)
                    Buffers: shared hit=23
                    ->  GroupAggregate (actual time=0.109..0.112 rows=1 loops=1)
                          Group Key: cal.staff_id
                          Buffers: shared hit=6
                          ->  Sort (actual time=0.100..0.103 rows=6 loops=1)
                                Sort Key: cal.staff_id
                                Sort Method: quicksort  Memory: 25kB
                                Buffers: shared hit=6
                                ->  Result (actual time=0.086..0.095 rows=6 loops=1)
                                      One-Time Filter: ((NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid)
                                      Buffers: shared hit=6
                                      ->  Hash Join (actual time=0.083..0.091 rows=6 loops=1)
                                            Hash Cond: (EXTRACT(isodow FROM g_1.d) = (wh.weekday)::numeric)
                                            Join Filter: ((NOT isempty((tstzrange((g_1.d + (wh.start_time)::interval), ((g_1.d + (wh.start_time)::interval) + ((wh.duration_min)::double precision * '00:01:00'::interval)), '[)'::text) * tstzrange(wh.valid_from, wh.valid_to, '[)'::text)))) AND ((tstzrange((g_1.d + (wh.start_time)::interval), ((g_1.d + (wh.start_time)::interval) + ((wh.duration_min)::double precision * '00:01:00'::interval)), '[)'::text) * tstzrange(wh.valid_from, wh.valid_to, '[)'::text)) && '["2026-12-13 18:30:00+00","2026-12-20 19:30:00+00")'::tstzrange))
                                            Rows Removed by Join Filter: 1
                                            Buffers: shared hit=6
                                            ->  Function Scan on generate_series g_1 (actual time=0.008..0.009 rows=9 loops=1)
                                            ->  Hash (actual time=0.059..0.060 rows=6 loops=1)
                                                  Buckets: 1024  Batches: 1  Memory Usage: 9kB
                                                  Buffers: shared hit=6
                                                  ->  Nested Loop (actual time=0.032..0.035 rows=6 loops=1)
                                                        Buffers: shared hit=6
                                                        ->  CTE Scan on cal (actual time=0.017..0.019 rows=1 loops=1)
                                                              Buffers: shared hit=3
                                                        ->  Bitmap Heap Scan on working_hours wh (actual time=0.013..0.014 rows=6 loops=1)
                                                              Recheck Cond: ((tenant_id = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid) AND (staff_id = cal.staff_id))
                                                              Heap Blocks: exact=1
                                                              Buffers: shared hit=3
                                                              ->  Bitmap Index Scan on working_hours_tenant_id_staff_id_weekday_idx (actual time=0.009..0.009 rows=6 loops=1)
                                                                    Index Cond: ((tenant_id = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid) AND (staff_id = cal.staff_id))
                                                                    Buffers: shared hit=2
                    ->  GroupAggregate (actual time=0.136..0.137 rows=1 loops=1)
                          Group Key: cal_1.staff_id
                          Buffers: shared hit=17
                          ->  Sort (actual time=0.120..0.124 rows=47 loops=1)
                                Sort Key: cal_1.staff_id
                                Sort Method: quicksort  Memory: 27kB
                                Buffers: shared hit=17
                                ->  Nested Loop (actual time=0.076..0.109 rows=47 loops=1)
                                      Buffers: shared hit=17
                                      ->  CTE Scan on cal cal_1 (actual time=0.000..0.001 rows=1 loops=1)
                                      ->  Append (actual time=0.074..0.102 rows=47 loops=1)
                                            Buffers: shared hit=17
                                            ->  Result (actual time=0.011..0.011 rows=0 loops=1)
                                                  One-Time Filter: ((NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid)
                                                  Buffers: shared hit=2
                                                  ->  Index Scan using holiday_tenant_id_starts_at_idx on holiday h (actual time=0.009..0.009 rows=0 loops=1)
                                                        Index Cond: ((tenant_id = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid) AND (starts_at < '2026-12-20 19:30:00+00'::timestamp with time zone))
                                                        Filter: (ends_at > '2026-12-13 18:30:00+00'::timestamp with time zone)
                                                        Rows Removed by Filter: 6
                                                        Buffers: shared hit=2
                                            ->  Result (actual time=0.025..0.025 rows=0 loops=1)
                                                  One-Time Filter: ((NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid)
                                                  Buffers: shared hit=2
                                                  ->  Index Only Scan using time_off_staff_range_idx on time_off t (actual time=0.024..0.024 rows=0 loops=1)
                                                        Index Cond: ((tenant_id = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid) AND (staff_id = cal_1.staff_id) AND (starts_at < '2026-12-20 19:30:00+00'::timestamp with time zone) AND (ends_at > '2026-12-13 18:30:00+00'::timestamp with time zone))
                                                        Heap Fetches: 0
                                                        Buffers: shared hit=2
                                            ->  Result (actual time=0.037..0.060 rows=47 loops=1)
                                                  One-Time Filter: ((NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid)
                                                  Buffers: shared hit=13
                                                  ->  Bitmap Heap Scan on booking b (actual time=0.036..0.050 rows=47 loops=1)
                                                        Recheck Cond: ((tenant_id = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid) AND (staff_id = cal_1.staff_id) AND (start_at < '2026-12-20 19:30:00+00'::timestamp with time zone) AND (end_at > '2026-12-13 18:30:00+00'::timestamp with time zone) AND (status = ANY ('{HELD,CONFIRMED}'::booking_status[])))
                                                        Filter: ((status = 'CONFIRMED'::booking_status) OR (hold_expires_at > '2026-12-05 06:19:39.432+00'::timestamp with time zone))
                                                        Rows Removed by Filter: 1
                                                        Heap Blocks: exact=8
                                                        Buffers: shared hit=13
                                                        ->  Bitmap Index Scan on booking_busy_idx (actual time=0.030..0.030 rows=48 loops=1)
                                                              Index Cond: ((tenant_id = 'dd4ad276-ded2-4404-899d-f7efc5fcd052'::uuid) AND (staff_id = cal_1.staff_id) AND (start_at < '2026-12-20 19:30:00+00'::timestamp with time zone) AND (end_at > '2026-12-13 18:30:00+00'::timestamp with time zone))
                                                              Buffers: shared hit=5
              ->  Function Scan on unnest wr (actual time=0.005..0.005 rows=6 loops=1)
        ->  Function Scan on generate_series g (actual time=0.003..0.006 rows=37 loops=6)
              Filter: ((s >= '2026-12-13 18:30:00+00'::timestamp with time zone) AND (s < '2026-12-20 18:30:00+00'::timestamp with time zone))
Planning Time: 0.700 ms
Execution Time: 1.128 ms
```

## Notes

- Holidays use the F05 btree `(tenant_id, starts_at)`: few rows per business.
- Slot cutting (`generate_series` per merged working range + `free @> tstzrange(s, s + need)`)
  costs ~0.5 ms for 1 calendar × 7 days; for 50 calendars it is most of the ~42 ms.
- Caching comes with F16.
