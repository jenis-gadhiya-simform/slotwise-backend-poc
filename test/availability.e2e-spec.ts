import { UTCDate } from '@date-fns/utc';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { addDays, addMinutes, addWeeks, startOfISOWeek } from 'date-fns';
import request from 'supertest';
import {
  BookingSource,
  BookingStatus,
  TenantStatus,
} from '../src/generated/prisma/client.js';
import {
  type ReferenceBooking,
  type ReferenceInput,
  referenceAvailability,
} from '../src/modules/availability/availability.reference.js';
import { AvailabilityRepository } from '../src/modules/availability/repositories/availability.repository.js';
import {
  type WeeklyWindow,
  timeOfDayToDate,
} from '../src/modules/catalog/working-hours.js';
import type { AdminPrismaService } from '../src/shared/database/prisma.service.js';
import { TenantPrismaService } from '../src/shared/database/tenant-prisma.service.js';
import type { TimeRange } from '../src/shared/time/time.js';
import { createTestApp, resetDatabase } from './support/auth-app.js';

// Requires `docker compose up -d` (Postgres + Redis). Data is written with
// the admin client: the endpoint under test is public and read-only.
describe('Availability (e2e)', () => {
  let app: NestExpressApplication;
  let admin: AdminPrismaService;
  const http = () => request(app.getHttpServer());

  const UNKNOWN_ID = '01937a1e-0000-7000-8000-000000000000';

  beforeAll(async () => {
    process.env.QUEUE_PREFIX = `e2e-availability-${process.pid}`;
    ({ app, admin } = await createTestApp());
    await resetDatabase(admin);
  });

  afterAll(async () => {
    await resetDatabase(admin);
    await app.close();
  });

  interface Business {
    tenantId: string;
    serviceId: string;
    maya: string;
    ravi: string;
    customerId: string;
  }

  /** A business with a 45 + 15 min service offered by Maya and Ravi. */
  async function createBusiness(slug: string): Promise<Business> {
    const tenant = await admin.tenant.create({
      data: { slug, name: slug },
      select: { id: true },
    });
    const tenantId = tenant.id;
    const [maya, ravi] = await Promise.all(
      ['Maya', 'Ravi'].map((displayName) =>
        admin.staff.create({
          data: { tenantId, displayName },
          select: { id: true },
        }),
      ),
    );
    const service = await admin.service.create({
      data: {
        tenantId,
        name: 'Haircut',
        durationMin: 45,
        bufferAfterMin: 15,
        priceMinor: 50_000,
      },
      select: { id: true },
    });
    await admin.staffService.createMany({
      data: [maya, ravi].map((s) => ({
        tenantId,
        staffId: s.id,
        serviceId: service.id,
      })),
    });
    const customer = await admin.customer.create({
      data: { tenantId, name: 'Priya' },
      select: { id: true },
    });
    return {
      tenantId,
      serviceId: service.id,
      maya: maya.id,
      ravi: ravi.id,
      customerId: customer.id,
    };
  }

  async function clearSchedules(tenantId: string) {
    const where = { tenantId };
    await admin.booking.deleteMany({ where });
    await admin.workingHours.deleteMany({ where });
    await admin.timeOff.deleteMany({ where });
    await admin.holiday.deleteMany({ where });
  }

  const hours = (tenantId: string, staffId: string, rows: WeeklyWindow[]) =>
    admin.workingHours.createMany({
      data: rows.map((r) => ({
        tenantId,
        staffId,
        weekday: r.weekday,
        startTime: timeOfDayToDate(r.startMinute),
        durationMin: r.durationMin,
        validFrom: r.validFrom ?? null,
        validTo: r.validTo ?? null,
      })),
    });

  const book = (
    biz: Business,
    staffId: string,
    startAt: Date,
    endAt: Date,
    status: BookingStatus,
    holdExpiresAt: Date | null = null,
  ) =>
    admin.booking.create({
      data: {
        tenantId: biz.tenantId,
        staffId,
        serviceId: biz.serviceId,
        customerId: biz.customerId,
        startAt,
        endAt,
        status,
        holdExpiresAt,
        priceMinor: 50_000,
        depositMinor: 0,
        source: BookingSource.ONLINE,
      },
    });

  const search = (slug: string, query: Record<string, string>) =>
    http().get(`/public/${slug}/availability`).query(query);

  describe('GET /public/:slug/availability', () => {
    let glow: Business;
    // A Monday at least a week ahead, so minimum notice and horizon never interfere.
    const monday = startOfISOWeek(addWeeks(new UTCDate(), 2));
    const at = (days: number, hhmm: string) => {
      const [h, m] = hhmm.split(':').map(Number);
      return new Date(addMinutes(addDays(monday, days), h * 60 + m).getTime());
    };
    const iso = (d: Date) => d.toISOString();

    beforeAll(async () => {
      glow = await createBusiness('glow-salon');
    });

    beforeEach(async () => {
      await clearSchedules(glow.tenantId);
      await admin.tenant.update({
        where: { id: glow.tenantId },
        data: {
          slotStepMin: 15,
          minNoticeMin: 120,
          maxHorizonDays: 90,
          status: TenantStatus.ACTIVE,
        },
      });
      await admin.service.update({
        where: { id: glow.serviceId },
        data: { active: true },
      });
      await admin.staff.updateMany({
        where: { tenantId: glow.tenantId },
        data: { active: true },
      });
    });

    it('lists slots on one calendar, stepped from the working window, with room for the buffer', async () => {
      // Mon 03:30–05:30 UTC (09:00–11:00 IST); 45 + 15 min needs 60.
      await hours(glow.tenantId, glow.maya, [
        { weekday: 1, startMinute: 210, durationMin: 120 },
      ]);
      const res = await search('glow-salon', {
        serviceId: glow.serviceId,
        staffId: glow.maya,
        from: iso(at(0, '00:00')),
        to: iso(at(1, '00:00')),
      }).expect(200);
      expect(res.body).toEqual({
        items: ['03:30', '03:45', '04:00', '04:15', '04:30'].map((t) => ({
          startsAt: iso(at(0, t)),
          staffId: glow.maya,
        })),
      });
    });

    it('without staffId, lists every active calendar that offers the service, sorted', async () => {
      await hours(glow.tenantId, glow.maya, [
        { weekday: 1, startMinute: 210, durationMin: 60 },
      ]);
      await hours(glow.tenantId, glow.ravi, [
        { weekday: 1, startMinute: 210, durationMin: 60 },
      ]);
      const query = {
        serviceId: glow.serviceId,
        from: iso(at(0, '00:00')),
        to: iso(at(1, '00:00')),
      };
      const both = await search('glow-salon', query).expect(200);
      const [first, second] = [glow.maya, glow.ravi].sort();
      expect(both.body.items).toEqual([
        { startsAt: iso(at(0, '03:30')), staffId: first },
        { startsAt: iso(at(0, '03:30')), staffId: second },
      ]);

      await admin.staff.update({
        where: { id: glow.ravi },
        data: { active: false },
      });
      const onlyMaya = await search('glow-salon', query).expect(200);
      expect(onlyMaya.body.items).toEqual([
        { startsAt: iso(at(0, '03:30')), staffId: glow.maya },
      ]);
    });

    it('a shift past UTC midnight gives continuous slots across the date change', async () => {
      // Sun 22:30 UTC + 180 min = Mon 04:00–07:00 IST.
      await hours(glow.tenantId, glow.maya, [
        { weekday: 7, startMinute: 22 * 60 + 30, durationMin: 180 },
      ]);
      await admin.tenant.update({
        where: { id: glow.tenantId },
        data: { slotStepMin: 30 },
      });
      const res = await search('glow-salon', {
        serviceId: glow.serviceId,
        staffId: glow.maya,
        from: iso(at(-1, '18:30')),
        to: iso(at(0, '18:30')),
      }).expect(200);
      expect(
        res.body.items.map((s: { startsAt: string }) => s.startsAt),
      ).toEqual(
        [
          at(-1, '22:30'),
          at(-1, '23:00'),
          at(-1, '23:30'),
          at(0, '00:00'),
          at(0, '00:30'),
        ].map(iso),
      );
    });

    it('an 18:30Z-bounded holiday removes exactly the local day inside it', async () => {
      // Mon 16:00–20:00 UTC and Tue 03:30–05:30 UTC; holiday = Tuesday IST.
      await hours(glow.tenantId, glow.maya, [
        { weekday: 1, startMinute: 16 * 60, durationMin: 240 },
        { weekday: 2, startMinute: 210, durationMin: 120 },
        { weekday: 3, startMinute: 210, durationMin: 60 },
      ]);
      await admin.holiday.create({
        data: {
          tenantId: glow.tenantId,
          name: 'Closed',
          startsAt: at(0, '18:30'),
          endsAt: at(1, '18:30'),
        },
      });
      await admin.tenant.update({
        where: { id: glow.tenantId },
        data: { slotStepMin: 30 },
      });
      const res = await search('glow-salon', {
        serviceId: glow.serviceId,
        staffId: glow.maya,
        from: iso(at(0, '00:00')),
        to: iso(at(3, '00:00')),
      }).expect(200);
      expect(
        res.body.items.map((s: { startsAt: string }) => s.startsAt),
      ).toEqual(
        [
          at(0, '16:00'),
          at(0, '16:30'),
          at(0, '17:00'),
          at(0, '17:30'),
          at(2, '03:30'),
        ].map(iso),
      );
    });

    it('bookings and live holds block their time; expired holds and cancellations do not', async () => {
      await hours(glow.tenantId, glow.maya, [
        { weekday: 1, startMinute: 0, durationMin: 6 * 60 },
      ]);
      await admin.tenant.update({
        where: { id: glow.tenantId },
        data: { slotStepMin: 60 },
      });
      const soon = addMinutes(new Date(), 10);
      const past = addMinutes(new Date(), -1);
      await book(
        glow,
        glow.maya,
        at(0, '01:00'),
        at(0, '02:00'),
        BookingStatus.CONFIRMED,
      );
      await book(
        glow,
        glow.maya,
        at(0, '02:00'),
        at(0, '03:00'),
        BookingStatus.HELD,
        soon,
      );
      await book(
        glow,
        glow.maya,
        at(0, '03:00'),
        at(0, '04:00'),
        BookingStatus.HELD,
        past,
      );
      await book(
        glow,
        glow.maya,
        at(0, '04:00'),
        at(0, '05:00'),
        BookingStatus.CANCELLED,
      );
      await admin.timeOff.create({
        data: {
          tenantId: glow.tenantId,
          staffId: glow.maya,
          startsAt: at(0, '05:00'),
          endsAt: at(0, '05:30'),
        },
      });
      const res = await search('glow-salon', {
        serviceId: glow.serviceId,
        staffId: glow.maya,
        from: iso(at(0, '00:00')),
        to: iso(at(1, '00:00')),
      }).expect(200);
      expect(
        res.body.items.map((s: { startsAt: string }) => s.startsAt),
      ).toEqual([at(0, '00:00'), at(0, '03:00'), at(0, '04:00')].map(iso));
    });

    it('applies the minimum notice and the horizon from tenant settings', async () => {
      // Every day 00:00–24:00, one-hour steps.
      await hours(
        glow.tenantId,
        glow.maya,
        [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
          weekday,
          startMinute: 0,
          durationMin: 1_440,
        })),
      );
      await admin.tenant.update({
        where: { id: glow.tenantId },
        data: { slotStepMin: 60, minNoticeMin: 180, maxHorizonDays: 1 },
      });
      const now = new Date();
      const res = await search('glow-salon', {
        serviceId: glow.serviceId,
        staffId: glow.maya,
        from: iso(addDays(now, -1)),
        to: iso(addDays(now, 5)),
      }).expect(200);
      const startsAt = res.body.items.map(
        (s: { startsAt: string }) => new Date(s.startsAt),
      ) as Date[];
      expect(startsAt.length).toBeGreaterThan(15);
      expect(startsAt.length).toBeLessThanOrEqual(21);
      for (const s of startsAt) {
        expect(s >= addMinutes(now, 180)).toBe(true);
        expect(s < addDays(now, 1)).toBe(true);
      }
    });

    it('answers 404 for unknown/suspended businesses, unknown/inactive services and calendars that do not offer it', async () => {
      const query = {
        serviceId: glow.serviceId,
        from: iso(at(0, '00:00')),
        to: iso(at(1, '00:00')),
      };
      await search('no-such-salon', query).expect(404);
      await search('glow-salon', { ...query, serviceId: UNKNOWN_ID }).expect(
        404,
      );
      await search('glow-salon', { ...query, staffId: UNKNOWN_ID }).expect(404);

      await admin.staff.update({
        where: { id: glow.ravi },
        data: { active: false },
      });
      await search('glow-salon', { ...query, staffId: glow.ravi }).expect(404);

      await admin.service.update({
        where: { id: glow.serviceId },
        data: { active: false },
      });
      await search('glow-salon', query).expect(404);

      await admin.service.update({
        where: { id: glow.serviceId },
        data: { active: true },
      });
      await admin.tenant.update({
        where: { id: glow.tenantId },
        data: { status: TenantStatus.SUSPENDED },
      });
      await search('glow-salon', query).expect(404);
    });

    it('GET /public/:slug/services lists active services offered by an active calendar', async () => {
      const color = await admin.service.create({
        data: {
          tenantId: glow.tenantId,
          name: 'Colour',
          durationMin: 90,
          priceMinor: 150_000,
          depositMinor: 50_000,
        },
        select: { id: true },
      });
      await admin.staffService.create({
        data: {
          tenantId: glow.tenantId,
          staffId: glow.ravi,
          serviceId: color.id,
        },
      });
      // Offered by nobody: hidden.
      await admin.service.create({
        data: {
          tenantId: glow.tenantId,
          name: 'Beard trim',
          durationMin: 15,
          priceMinor: 20_000,
        },
      });

      const res = await http().get('/public/glow-salon/services').expect(200);
      expect(res.body).toEqual({
        items: [
          {
            id: color.id,
            name: 'Colour',
            durationMin: 90,
            priceMinor: 150_000,
            depositMinor: 50_000,
            staffIds: [glow.ravi],
          },
          {
            id: glow.serviceId,
            name: 'Haircut',
            durationMin: 45,
            priceMinor: 50_000,
            depositMinor: 0,
            staffIds: [glow.maya, glow.ravi].sort(),
          },
        ],
      });

      // Ravi pauses: Colour has no one left; Haircut keeps Maya.
      await admin.staff.update({
        where: { id: glow.ravi },
        data: { active: false },
      });
      const paused = await http()
        .get('/public/glow-salon/services')
        .expect(200);
      expect(paused.body.items).toEqual([
        expect.objectContaining({ name: 'Haircut', staffIds: [glow.maya] }),
      ]);

      await admin.staffService.deleteMany({ where: { serviceId: color.id } });
      await admin.service.delete({ where: { id: color.id } });
      await admin.service.deleteMany({
        where: { tenantId: glow.tenantId, name: 'Beard trim' },
      });
      await http().get('/public/no-such-salon/services').expect(404);
    });

    it("never shows another business's service or calendar", async () => {
      const urban = await createBusiness('urban-cuts');
      await hours(urban.tenantId, urban.maya, [
        { weekday: 1, startMinute: 210, durationMin: 120 },
      ]);
      const query = { from: iso(at(0, '00:00')), to: iso(at(1, '00:00')) };
      await search('glow-salon', {
        ...query,
        serviceId: urban.serviceId,
      }).expect(404);
      await search('glow-salon', {
        ...query,
        serviceId: glow.serviceId,
        staffId: urban.maya,
      }).expect(404);
      const ok = await search('urban-cuts', {
        ...query,
        serviceId: urban.serviceId,
      }).expect(200);
      expect(ok.body.items.length).toBeGreaterThan(0);
    });

    it('validates the window: UTC only, to after from, at most 31 days', async () => {
      const base = { serviceId: glow.serviceId };
      const bad = await search('glow-salon', {
        ...base,
        from: '2026-12-07T00:00:00',
        to: iso(at(1, '00:00')),
      }).expect(400);
      expect(bad.body.error.code).toBe('VALIDATION_FAILED');
      await search('glow-salon', {
        ...base,
        from: '2026-12-07T05:30:00+05:30',
        to: iso(at(1, '00:00')),
      }).expect(400);
      await search('glow-salon', {
        from: iso(at(0, '00:00')),
        to: iso(at(1, '00:00')),
      }).expect(400);

      const backwards = await search('glow-salon', {
        ...base,
        from: iso(at(1, '00:00')),
        to: iso(at(0, '00:00')),
      }).expect(422);
      expect(backwards.body.error.code).toBe('INVALID_TIME_RANGE');
      await search('glow-salon', {
        ...base,
        from: iso(at(0, '00:00')),
        to: iso(at(31, '00:01')),
      }).expect(422);
      await search('glow-salon', {
        ...base,
        from: iso(at(0, '00:00')),
        to: iso(at(31, '00:00')),
      }).expect(200);
    });
  });

  /**
   * Property test (F06 acceptance): the SQL query and the TypeScript
   * reference agree on 500 random schedules. Seeded, so a failure
   * reproduces; the failing seed and input are in the assertion message.
   */
  describe('SQL matches the TypeScript reference', () => {
    const SCHEDULES = 500;
    const OCCUPYING = new Set<BookingStatus>([
      BookingStatus.HELD,
      BookingStatus.CONFIRMED,
    ]);

    function mulberry32(seed: number) {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let x = a;
        x = Math.imul(x ^ (x >>> 15), x | 1);
        x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
        return ((x ^ (x >>> 14)) >>> 0) / 4_294_967_296;
      };
    }

    it(
      `agrees on ${SCHEDULES} random schedules`,
      { timeout: 180_000 },
      async () => {
        const biz = await createBusiness('property-salon');
        const extra = await admin.staff.create({
          data: { tenantId: biz.tenantId, displayName: 'Kabir' },
          select: { id: true },
        });
        const staffIds = [biz.maya, biz.ravi, extra.id];
        const repository = app.get(AvailabilityRepository);
        const tenantPrisma = app.get(TenantPrismaService);
        const base = new Date('2027-03-01T00:00:00Z'); // a Monday
        let withSlots = 0;

        for (let seed = 1; seed <= SCHEDULES; seed++) {
          const rand = mulberry32(seed);
          const int = (lo: number, hi: number) =>
            lo + Math.floor(rand() * (hi - lo + 1));
          const pick = <T>(items: readonly T[]) =>
            items[int(0, items.length - 1)];
          const minute = (lo: number, hi: number) =>
            addMinutes(base, int(lo, hi));
          const range = (lo: number, hi: number, maxLen: number): TimeRange => {
            const start = minute(lo, hi);
            return { start, end: addMinutes(start, int(1, maxLen)) };
          };

          await clearSchedules(biz.tenantId);
          await admin.staffService.deleteMany({
            where: { tenantId: biz.tenantId },
          });

          const service = {
            durationMin: pick([15, 30, 45, 60, 90]),
            bufferAfterMin: pick([0, 0, 5, 10, 15]),
          };
          await admin.service.update({
            where: { id: biz.serviceId },
            data: service,
          });

          // Which calendars are active and offer the service.
          const activeIds: string[] = [];
          for (const staffId of staffIds) {
            const active = rand() < 0.85;
            await admin.staff.update({
              where: { id: staffId },
              data: { active },
            });
            if (rand() < 0.8) {
              await admin.staffService.create({
                data: {
                  tenantId: biz.tenantId,
                  staffId,
                  serviceId: biz.serviceId,
                },
              });
              if (active) activeIds.push(staffId);
            }
          }

          const days = 10 * 1_440;
          const staffSchedules: ReferenceInput['staff'] = [];
          const bookings: ReferenceBooking[] = [];
          const now = minute(-2 * 1_440, 1_440);
          for (const staffId of staffIds) {
            const workingHours: WeeklyWindow[] = Array.from(
              { length: int(0, 5) },
              () => {
                const validFrom = rand() < 0.15 ? minute(0, days) : null;
                const validTo =
                  rand() < 0.15
                    ? addMinutes(validFrom ?? base, int(60, days))
                    : null;
                return {
                  weekday: int(1, 7),
                  startMinute: int(0, 1_439),
                  durationMin: int(15, 900),
                  validFrom,
                  validTo,
                };
              },
            );
            const timeOff = Array.from({ length: int(0, 3) }, () =>
              range(-1_440, days, 3 * 1_440),
            );
            for (let i = int(0, 12); i > 0; i--) {
              const r = range(-1_440, days, 180);
              const status = pick([
                BookingStatus.CONFIRMED,
                BookingStatus.HELD,
                BookingStatus.CANCELLED,
                BookingStatus.EXPIRED,
                BookingStatus.COMPLETED,
              ]);
              const holdExpiresAt =
                status === BookingStatus.HELD
                  ? addMinutes(now, int(-30, 30))
                  : null;
              // booking_no_overlap (F07): HELD/CONFIRMED rows of one
              // calendar never overlap, expired or not. A clash becomes a
              // cancellation (same random sequence either way).
              const clashes = bookings.some(
                (b) =>
                  b.staffId === staffId &&
                  OCCUPYING.has(b.status) &&
                  b.startAt < r.end &&
                  r.start < b.endAt,
              );
              bookings.push(
                OCCUPYING.has(status) && clashes
                  ? {
                      staffId,
                      startAt: r.start,
                      endAt: r.end,
                      status: BookingStatus.CANCELLED,
                      holdExpiresAt: null,
                    }
                  : {
                      staffId,
                      startAt: r.start,
                      endAt: r.end,
                      status,
                      holdExpiresAt,
                    },
              );
            }
            await hours(biz.tenantId, staffId, workingHours);
            if (timeOff.length > 0) {
              await admin.timeOff.createMany({
                data: timeOff.map((r) => ({
                  tenantId: biz.tenantId,
                  staffId,
                  startsAt: r.start,
                  endsAt: r.end,
                })),
              });
            }
            if (activeIds.includes(staffId)) {
              staffSchedules.push({ id: staffId, workingHours, timeOff });
            }
          }
          if (bookings.length > 0) {
            await admin.booking.createMany({
              data: bookings.map((b) => ({
                tenantId: biz.tenantId,
                serviceId: biz.serviceId,
                customerId: biz.customerId,
                priceMinor: 50_000,
                depositMinor: 0,
                source: BookingSource.ONLINE,
                ...b,
              })),
            });
          }
          const holidays = Array.from({ length: int(0, 2) }, () =>
            range(-1_440, days, 2 * 1_440),
          );
          if (holidays.length > 0) {
            await admin.holiday.createMany({
              data: holidays.map((r) => ({
                tenantId: biz.tenantId,
                name: 'Holiday',
                startsAt: r.start,
                endsAt: r.end,
              })),
            });
          }

          const from = minute(0, 3 * 1_440);
          const settings = {
            from,
            to: addMinutes(from, int(60, 7 * 1_440)),
            now,
            slotStepMin: pick([5, 10, 15, 30, 45, 60]),
            minNoticeMin: pick([0, 0, 60, 120]),
            maxHorizonDays: pick([2, 7, 90]),
          };
          // Sometimes one calendar (possibly inactive or not offering it).
          const staffId = rand() < 0.4 ? pick(staffIds) : null;

          const expected = referenceAvailability({
            ...settings,
            service,
            staff: staffSchedules.filter((s) => !staffId || s.id === staffId),
            holidays,
            bookings,
          });
          const actual = await tenantPrisma.run(biz.tenantId, (tx) =>
            repository.freeSlots(
              {
                tenantId: biz.tenantId,
                serviceId: biz.serviceId,
                staffId,
                ...service,
                ...settings,
              },
              tx,
            ),
          );
          const show = (slots: { startsAt: Date; staffId: string }[]) =>
            slots.map((s) => `${s.startsAt.toISOString()} ${s.staffId}`);
          expect(show(actual), `seed ${seed}`).toEqual(show(expected));
          if (expected.length > 0) withSlots++;
        }
        // Guard against a generator that only produces empty answers (~40% have slots).
        expect(withSlots).toBeGreaterThan(SCHEDULES * 0.3);
      },
    );
  });
});
