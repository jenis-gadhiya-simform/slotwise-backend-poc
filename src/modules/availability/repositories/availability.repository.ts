import { Injectable } from '@nestjs/common';
import { UTCDate } from '@date-fns/utc';
import {
  addDays,
  addMinutes,
  isBefore,
  max,
  min,
  startOfDay,
  subDays,
} from 'date-fns';
import { BookingStatus, Prisma } from '../../../generated/prisma/client.js';
import type { AvailabilityQuery, Slot } from '../availability.types.js';

type Tx = Prisma.TransactionClient;

/** Statuses that can occupy time: literals in the SQL text, so the planner matches `booking_busy_idx`'s predicate. */
const OCCUPYING = Prisma.raw(
  `'${BookingStatus.HELD}'::booking_status, '${BookingStatus.CONFIRMED}'::booking_status`,
);
const CONFIRMED = Prisma.raw(`'${BookingStatus.CONFIRMED}'::booking_status`);

/**
 * Where a slot may start: `[earliest, latest)`, with earliest = max(from,
 * now + notice) and latest = min(to, now + horizon). Null when empty.
 */
export function slotStartBounds(
  query: Pick<
    AvailabilityQuery,
    'from' | 'to' | 'now' | 'minNoticeMin' | 'maxHorizonDays'
  >,
): { earliest: Date; latest: Date } | null {
  const earliest = max([query.from, addMinutes(query.now, query.minNoticeMin)]);
  const latest = min([query.to, addDays(query.now, query.maxHorizonDays)]);
  return isBefore(earliest, latest) ? { earliest, latest } : null;
}

/**
 * The free-slot query (F06) as SQL, all interval maths in PostgreSQL range
 * types. Sessions run in UTC (`PrismaService`), so `date_trunc`, `isodow`
 * and `+ interval` are UTC. Steps (see `availability.reference.ts`, the
 * TypeScript twin the property test compares against):
 *
 * - `cal`: active calendars of the tenant that offer the service.
 * - `work`: working-hours rows expanded over the UTC days from the day
 *   before `earliest` to `latest + need`, clipped to their validity, kept
 *   when they meet the window, merged per calendar with `range_agg`.
 * - `busy`: holidays + time off + bookings that occupy time (CONFIRMED, or
 *   HELD with `hold_expires_at > now`), as one `tstzmultirange` per calendar.
 *   Booking `end_at` already includes the buffer. `ignoreBookingId` leaves
 *   out the booking being rescheduled (F07).
 * - slots: `generate_series` from the start of each merged working range in
 *   `slotStepMin` steps; keep `s` in `[earliest, latest)` whose `[s, s +
 *   need)` lies in `work - busy`.
 *
 * The window is a constant and busy time is read per calendar in a
 * correlated `LATERAL`, so each calendar's bookings and time off come from
 * one GiST index scan (`booking_busy_idx`, `time_off_staff_range_idx`).
 * Overlap with the window is written `start < windowEnd AND end > lo`, not
 * `tstzrange(…) && win`: under row-level security only leakproof operators
 * become index conditions, and range `&&` isn't one (timestamp `<`/`>` are).
 * See docs/perf/availability-explain.md.
 *
 * Exported for the perf scripts (`scripts/perf/`) and the property test.
 */
export function availabilitySql(query: AvailabilityQuery): Prisma.Sql | null {
  const bounds = slotStartBounds(query);
  if (!bounds) return null;
  const { tenantId, serviceId, staffId, now, slotStepMin } = query;
  const needMin = query.durationMin + query.bufferAfterMin;
  const lo = bounds.earliest;
  const hi = bounds.latest;
  const windowEnd = addMinutes(hi, needMin);
  const firstDay = subDays(startOfDay(new UTCDate(lo)), 1);

  const tenant = Prisma.sql`${tenantId}::uuid`;
  const need = Prisma.sql`(${needMin}::int * interval '1 minute')`;
  const win = Prisma.sql`tstzrange(${lo}::timestamptz, ${windowEnd}::timestamptz, '[)')`;
  const staffFilter = staffId
    ? Prisma.sql`AND st.id = ${staffId}::uuid`
    : Prisma.empty;
  const ignoreBooking = query.ignoreBookingId
    ? Prisma.sql`AND b.id <> ${query.ignoreBookingId}::uuid`
    : Prisma.empty;

  return Prisma.sql`
    WITH cal AS MATERIALIZED (
      SELECT st.id AS staff_id
      FROM staff st
      WHERE st.tenant_id = ${tenant} AND st.active ${staffFilter}
        AND EXISTS (
          SELECT 1 FROM staff_service ss
          WHERE ss.tenant_id = ${tenant} AND ss.staff_id = st.id AND ss.service_id = ${serviceId}::uuid
        )
    ),
    work AS (
      SELECT cal.staff_id, range_agg(o.r) AS work
      FROM cal
      CROSS JOIN LATERAL (
        SELECT tstzrange(g.d + wh.start_time::interval,
                         g.d + wh.start_time::interval + wh.duration_min * interval '1 minute', '[)')
               * tstzrange(wh.valid_from, wh.valid_to, '[)') AS r
        FROM working_hours wh
        JOIN generate_series(${new Date(firstDay.getTime())}::timestamptz, ${windowEnd}::timestamptz,
                             interval '1 day') AS g(d)
          ON extract(isodow FROM g.d) = wh.weekday
        WHERE wh.tenant_id = ${tenant} AND wh.staff_id = cal.staff_id
      ) o
      WHERE NOT isempty(o.r) AND o.r && ${win}
      GROUP BY cal.staff_id
    ),
    busy AS (
      SELECT cal.staff_id, range_agg(x.r) AS busy
      FROM cal
      CROSS JOIN LATERAL (
        SELECT tstzrange(h.starts_at, h.ends_at, '[)') AS r
        FROM holiday h
        WHERE h.tenant_id = ${tenant}
          AND h.starts_at < ${windowEnd}::timestamptz AND h.ends_at > ${lo}::timestamptz
        UNION ALL
        SELECT tstzrange(t.starts_at, t.ends_at, '[)')
        FROM time_off t
        WHERE t.tenant_id = ${tenant} AND t.staff_id = cal.staff_id
          AND t.starts_at < ${windowEnd}::timestamptz AND t.ends_at > ${lo}::timestamptz
          -- Always true (CHECK); matches time_off_staff_range_idx's predicate.
          AND t.ends_at > t.starts_at
        UNION ALL
        SELECT tstzrange(b.start_at, b.end_at, '[)')
        FROM booking b
        WHERE b.tenant_id = ${tenant} AND b.staff_id = cal.staff_id
          AND b.status IN (${OCCUPYING})
          AND b.start_at < ${windowEnd}::timestamptz AND b.end_at > ${lo}::timestamptz
          AND (b.status = ${CONFIRMED} OR b.hold_expires_at > ${now}::timestamptz)
          ${ignoreBooking}
      ) x
      GROUP BY cal.staff_id
    )
    SELECT g.s AS "startsAt", w.staff_id::text AS "staffId"
    FROM work w
    LEFT JOIN busy ON busy.staff_id = w.staff_id
    CROSS JOIN LATERAL (
      SELECT w.work - coalesce(busy.busy, '{}'::tstzmultirange) AS free
    ) f
    CROSS JOIN LATERAL unnest(w.work) AS wr(r)
    CROSS JOIN LATERAL generate_series(lower(wr.r), upper(wr.r) - ${need},
                                       ${slotStepMin}::int * interval '1 minute') AS g(s)
    WHERE g.s >= ${lo}::timestamptz AND g.s < ${hi}::timestamptz
      AND f.free @> tstzrange(g.s, g.s + ${need}, '[)')
    ORDER BY g.s, w.staff_id`;
}

/**
 * Reads for availability search (F06). Tenant tables: run inside
 * `TenantPrismaService.run()`; every method takes `tenantId` first.
 */
@Injectable()
export class AvailabilityRepository {
  /** The service if it exists in the tenant and is active. */
  async findActiveService(tenantId: string, serviceId: string, tx: Tx) {
    return tx.service.findFirst({
      where: { id: serviceId, tenantId, active: true },
      select: { id: true, durationMin: true, bufferAfterMin: true },
    });
  }

  /** Whether `staffId` is an active calendar of the tenant that offers the service. */
  async staffOffersService(
    tenantId: string,
    staffId: string,
    serviceId: string,
    tx: Tx,
  ): Promise<boolean> {
    const row = await tx.staffService.findFirst({
      where: { tenantId, staffId, serviceId, staff: { active: true } },
      select: { staffId: true },
    });
    return row !== null;
  }

  /**
   * Services the public booking page offers: active, with at least one
   * active calendar that offers them, and those calendars' ids. By name.
   */
  async listPublicServices(tenantId: string, tx: Tx) {
    const offeredByActive = { staff: { active: true } };
    const rows = await tx.service.findMany({
      where: { tenantId, active: true, staff: { some: offeredByActive } },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        name: true,
        durationMin: true,
        priceMinor: true,
        depositMinor: true,
        staff: {
          where: offeredByActive,
          orderBy: { staffId: 'asc' },
          select: { staffId: true },
        },
      },
    });
    return rows.map(({ staff, ...service }) => ({
      ...service,
      staffIds: staff.map((s) => s.staffId),
    }));
  }

  /** Bookable starts, sorted by start then staff id. */
  async freeSlots(query: AvailabilityQuery, tx: Tx): Promise<Slot[]> {
    const sql = availabilitySql(query);
    if (!sql) return [];
    return tx.$queryRaw<Slot[]>(sql);
  }
}
