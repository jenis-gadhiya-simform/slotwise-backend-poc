-- Availability (F06): indexes the app role can use under row-level security.
--
-- With RLS on, PostgreSQL only evaluates *leakproof* operators before the
-- tenant policy, so only those become index conditions. `uuid =` and
-- `timestamptz < / >` are leakproof; range `&&` (range_overlaps) is not. The
-- `tstzrange(start_at, end_at)` GiST indexes from add_availability were
-- therefore used only for (tenant_id, staff_id), and every occupying
-- booking of the calendar was read and filtered. These replace them with
-- GiST over the scalar columns (btree_gist): the query asks
-- `start_at < $windowEnd AND end_at > $windowStart` (the same as `[)`
-- overlap, given end > start), and all four columns are index conditions.
-- See docs/perf/availability-explain.md.

DROP INDEX "booking_busy_idx";
CREATE INDEX "booking_busy_idx" ON "booking"
  USING gist ("tenant_id", "staff_id", "start_at", "end_at")
  WHERE "status" IN ('HELD', 'CONFIRMED');

-- Partial (the predicate always holds, see time_off_range_check) so that
-- Prisma, which can't express GiST over uuid/timestamptz, leaves it alone;
-- the query repeats `ends_at > starts_at` so the planner can use it.
DROP INDEX "time_off_staff_range_idx";
CREATE INDEX "time_off_staff_range_idx" ON "time_off"
  USING gist ("tenant_id", "staff_id", "starts_at", "ends_at")
  WHERE "ends_at" > "starts_at";
