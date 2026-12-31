import { randomUUID } from 'node:crypto';
import { UTCDate } from '@date-fns/utc';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { addDays, addMinutes, startOfDay } from 'date-fns';
import request from 'supertest';
import {
  BookingSource,
  BookingStatus,
  MemberRole,
} from '../src/generated/prisma/client.js';
import { timeOfDayToDate } from '../src/modules/catalog/working-hours.js';
import type {
  AdminPrismaService,
  PrismaService,
} from '../src/shared/database/prisma.service.js';
import {
  createActiveUser,
  createTestApp,
  resetDatabase,
  testHasher,
} from './support/auth-app.js';

// Requires `docker compose up -d`. F07: booking, changes and, above all, no
// double bookings under concurrency.
describe('Bookings (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let admin: AdminPrismaService;
  const http = () => request(app.getHttpServer());

  const PASSWORD = 'correct horse battery staple';
  const SLUG = 'glow-salon';

  let tenantId: string;
  /** Calendars. */
  let maya: string;
  let ravi: string;
  /** Services: Haircut 45 + 15 min buffer, Trim 45 + 0, Colour 60 with a ₹100 deposit. */
  let haircut: string;
  let trim: string;
  let colour: string;
  const tokens = {} as Record<
    'OWNER' | 'RECEPTIONIST' | 'MAYA' | 'RAVI' | 'PRIYA' | 'ARJUN',
    string
  >;

  /** Three days ahead (outside the 24 h customer window), UTC. */
  const day = startOfDay(addDays(new UTCDate(), 3));
  const at = (hhmm: string, days = 0) => {
    const [h, m] = hhmm.split(':').map(Number);
    return new Date(addMinutes(addDays(day, days), h * 60 + m).getTime());
  };
  const iso = (d: Date) => d.toISOString();

  const staffLogin = async (email: string) =>
    (
      await http()
        .post('/auth/staff/login')
        .send({ email, password: PASSWORD })
        .expect(200)
    ).body.accessToken as string;

  async function customerToken(email: string): Promise<string> {
    await prisma.customerAccount.create({
      data: {
        email,
        passwordHash: await testHasher.hash(PASSWORD),
        emailVerifiedAt: new Date(),
      },
    });
    const res = await http()
      .post('/auth/customer/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    return res.body.accessToken as string;
  }

  async function member(
    email: string,
    role: MemberRole,
    calendar?: string,
  ): Promise<{ token: string; staffId: string | null }> {
    const user = await createActiveUser(prisma, { email, password: PASSWORD });
    const staff = calendar
      ? await admin.staff.create({
          data: { tenantId, displayName: calendar },
          select: { id: true },
        })
      : null;
    await admin.membership.create({
      data: { tenantId, userId: user.id, role, staffId: staff?.id ?? null },
    });
    return { token: await staffLogin(email), staffId: staff?.id ?? null };
  }

  const as = (token: string) => ({
    get: (path: string) => http().get(path).auth(token, { type: 'bearer' }),
    post: (path: string, body: object = {}) =>
      http().post(path).auth(token, { type: 'bearer' }).send(body),
  });

  /** `POST /public/:slug/bookings` with a fresh Idempotency-Key. */
  const bookOnline = (
    token: string,
    body: Record<string, unknown>,
    key: string = randomUUID(),
  ) =>
    http()
      .post(`/public/${SLUG}/bookings`)
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', key)
      .send({ customer: { name: 'Priya' }, ...body });

  beforeAll(async () => {
    process.env.QUEUE_PREFIX = `e2e-bookings-${process.pid}`;
    process.env.AUTH_THROTTLE_LIMIT = '1000';
    process.env.THROTTLE_LIMIT = '10000';
    ({ app, prisma, admin } = await createTestApp());
    await resetDatabase(admin);

    const tenant = await admin.tenant.create({
      data: {
        slug: SLUG,
        name: 'Glow Salon',
        slotStepMin: 15,
        minNoticeMin: 0,
        maxHorizonDays: 90,
      },
      select: { id: true },
    });
    tenantId = tenant.id;

    const owner = await member('owner@glow.example', MemberRole.OWNER);
    const desk = await member('desk@glow.example', MemberRole.RECEPTIONIST);
    const mayaMember = await member(
      'maya@glow.example',
      MemberRole.STAFF,
      'Maya',
    );
    const raviMember = await member(
      'ravi@glow.example',
      MemberRole.STAFF,
      'Ravi',
    );
    maya = mayaMember.staffId!;
    ravi = raviMember.staffId!;
    tokens.OWNER = owner.token;
    tokens.RECEPTIONIST = desk.token;
    tokens.MAYA = mayaMember.token;
    tokens.RAVI = raviMember.token;
    tokens.PRIYA = await customerToken('priya@example.com');
    tokens.ARJUN = await customerToken('arjun@example.com');

    const service = (
      name: string,
      durationMin: number,
      bufferAfterMin: number,
      depositMinor = 0,
    ) =>
      admin.service.create({
        data: {
          tenantId,
          name,
          durationMin,
          bufferAfterMin,
          priceMinor: 50_000,
          depositMinor,
        },
        select: { id: true },
      });
    haircut = (await service('Haircut', 45, 15)).id;
    trim = (await service('Trim', 45, 0)).id;
    colour = (await service('Colour', 60, 0, 10_000)).id;
    await admin.staffService.createMany({
      data: [maya, ravi].flatMap((staffId) =>
        [haircut, trim, colour].map((serviceId) => ({
          tenantId,
          staffId,
          serviceId,
        })),
      ),
    });
    // 03:30–13:30Z (09:00–19:00 IST) every day, both calendars.
    await admin.workingHours.createMany({
      data: [maya, ravi].flatMap((staffId) =>
        [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
          tenantId,
          staffId,
          weekday,
          startTime: timeOfDayToDate(210),
          durationMin: 600,
        })),
      ),
    });
  });

  beforeEach(async () => {
    await admin.booking.deleteMany({ where: { tenantId } });
    await admin.customer.deleteMany({ where: { tenantId } });
    await admin.tenant.update({
      where: { id: tenantId },
      data: { cancellationWindowHours: 24, staffEditPastHours: 24 },
    });
  });

  afterAll(async () => {
    await resetDatabase(admin);
    await app.close();
  });

  /** A booking written directly, for states the API can't create (past, lapsed holds). */
  async function seedBooking(data: {
    staffId: string;
    startAt: Date;
    endAt: Date;
    status: BookingStatus;
    holdExpiresAt?: Date | null;
  }) {
    const customer = await admin.customer.create({
      data: { tenantId, name: 'Walk-in' },
      select: { id: true },
    });
    return admin.booking.create({
      data: {
        tenantId,
        serviceId: trim,
        customerId: customer.id,
        priceMinor: 50_000,
        depositMinor: 0,
        source: BookingSource.STAFF,
        holdExpiresAt: null,
        ...data,
      },
      select: { id: true },
    });
  }

  const occupying = (staffId: string) =>
    admin.booking.count({
      where: {
        tenantId,
        staffId,
        status: { in: [BookingStatus.HELD, BookingStatus.CONFIRMED] },
      },
    });

  describe('POST /public/:slug/bookings', () => {
    it('books a free time: CONFIRMED with no deposit, the customer is recorded, audited', async () => {
      const res = await bookOnline(tokens.PRIYA, {
        serviceId: haircut,
        staffId: maya,
        startAt: iso(at('04:30')),
        customer: { name: 'Priya Shah', phone: '+919876543210' },
      }).expect(201);
      expect(res.body).toMatchObject({
        status: 'CONFIRMED',
        startAt: iso(at('04:30')),
        endAt: iso(at('05:30')), // 45 min + 15 min buffer
        priceMinor: 50_000,
        depositMinor: 0,
        holdExpiresAt: null,
        version: 0,
        paymentRequired: false,
        business: { slug: SLUG, name: 'Glow Salon' },
        staff: { id: maya, displayName: 'Maya' },
        service: { id: haircut, name: 'Haircut', durationMin: 45 },
      });

      const customer = await admin.customer.findFirstOrThrow({
        where: { tenantId },
      });
      expect(customer).toMatchObject({
        name: 'Priya Shah',
        email: 'priya@example.com',
        phoneE164: '+919876543210',
      });
      const entry = await admin.auditLog.findFirstOrThrow({
        where: { tenantId, action: 'booking.created' },
      });
      expect(entry).toMatchObject({
        actorType: 'CUSTOMER',
        entityId: res.body.id,
      });

      // The time is gone from the booking page.
      const slots = await http()
        .get(`/public/${SLUG}/availability`)
        .query({
          serviceId: haircut,
          staffId: maya,
          from: iso(at('00:00')),
          to: iso(at('00:00', 1)),
        })
        .expect(200);
      const starts = slots.body.items.map(
        (s: { startsAt: string }) => s.startsAt,
      );
      expect(starts).not.toContain(iso(at('04:30')));
      expect(starts).toContain(iso(at('05:30')));
    });

    it('a service with a deposit is HELD for 10 minutes and asks for payment', async () => {
      const before = Date.now();
      const res = await bookOnline(tokens.PRIYA, {
        serviceId: colour,
        startAt: iso(at('06:00')),
      }).expect(201);
      expect(res.body).toMatchObject({
        status: 'HELD',
        depositMinor: 10_000,
        paymentRequired: true,
      });
      const holdMs = Date.parse(res.body.holdExpiresAt as string) - before;
      expect(holdMs).toBeGreaterThan(9 * 60_000);
      expect(holdMs).toBeLessThanOrEqual(10 * 60_000 + 5_000);
    });

    it('Idempotency-Key: required, and a retry replays the first response', async () => {
      await http()
        .post(`/public/${SLUG}/bookings`)
        .auth(tokens.PRIYA, { type: 'bearer' })
        .send({
          serviceId: trim,
          startAt: iso(at('04:30')),
          customer: { name: 'Priya' },
        })
        .expect(400);

      const key = randomUUID();
      const body = {
        serviceId: trim,
        staffId: maya,
        startAt: iso(at('04:30')),
      };
      const first = await bookOnline(tokens.PRIYA, body, key).expect(201);
      const retry = await bookOnline(tokens.PRIYA, body, key).expect(201);
      expect(retry.headers['idempotent-replayed']).toBe('true');
      expect(retry.body.id).toBe(first.body.id);
      expect(await occupying(maya)).toBe(1);

      // Same key, different body: refused, not replayed.
      await bookOnline(
        tokens.PRIYA,
        { ...body, startAt: iso(at('07:00')) },
        key,
      ).expect(422);
      // Keys are per account: Arjun's identical key is his own booking attempt.
      await bookOnline(tokens.ARJUN, body, key).expect(409);
    });

    it('50 parallel requests for one slot: exactly one booking', async () => {
      const customers = await Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          customerToken(`racer-${i}@example.com`),
        ),
      );
      const results = await Promise.all(
        customers.map((token) =>
          bookOnline(token, {
            serviceId: trim,
            staffId: maya,
            startAt: iso(at('08:00')),
          }),
        ),
      );
      const statuses = results.map((r) => r.status);
      expect(statuses.filter((s) => s === 201)).toHaveLength(1);
      expect(statuses.filter((s) => s === 409)).toHaveLength(49);
      for (const res of results.filter((r) => r.status === 409)) {
        // SLOT_TAKEN: lost the race at the constraint; SLOT_UNAVAILABLE:
        // arrived after the winner committed and failed the pre-check.
        expect(['SLOT_TAKEN', 'SLOT_UNAVAILABLE']).toContain(
          res.body.error.code,
        );
      }
      expect(await occupying(maya)).toBe(1);
      await admin.customerAccount.deleteMany({
        where: { email: { startsWith: 'racer-' } },
      });
    });

    it('two calendars can both be booked at 10:00; "anyone" fills them, then 409', async () => {
      const body = { serviceId: trim, startAt: iso(at('04:30')) };
      const first = await bookOnline(tokens.PRIYA, body).expect(201);
      const second = await bookOnline(tokens.ARJUN, body).expect(201);
      expect(new Set([first.body.staff.id, second.body.staff.id])).toEqual(
        new Set([maya, ravi]),
      );
      const third = await bookOnline(tokens.PRIYA, body).expect(409);
      expect(third.body.error.code).toBe('SLOT_UNAVAILABLE');
    });

    it('back-to-back bookings fit; with a 15-min buffer the second one fails', async () => {
      await bookOnline(tokens.PRIYA, {
        serviceId: trim,
        staffId: maya,
        startAt: iso(at('04:30')),
      }).expect(201);
      await bookOnline(tokens.ARJUN, {
        serviceId: trim,
        staffId: maya,
        startAt: iso(at('05:15')),
      }).expect(201);

      await bookOnline(tokens.PRIYA, {
        serviceId: haircut,
        staffId: ravi,
        startAt: iso(at('04:30')),
      }).expect(201);
      const res = await bookOnline(tokens.ARJUN, {
        serviceId: trim,
        staffId: ravi,
        startAt: iso(at('05:15')),
      }).expect(409);
      expect(res.body.error.code).toBe('SLOT_UNAVAILABLE');
    });

    it('a lapsed hold does not block, even before the sweep runs', async () => {
      const lapsed = await seedBooking({
        staffId: maya,
        startAt: at('04:30'),
        endAt: at('05:15'),
        status: BookingStatus.HELD,
        holdExpiresAt: addMinutes(new Date(), -1),
      });
      await bookOnline(tokens.PRIYA, {
        serviceId: trim,
        staffId: maya,
        startAt: iso(at('04:30')),
      }).expect(201);
      const old = await admin.booking.findUniqueOrThrow({
        where: { id: lapsed.id },
      });
      expect(old.status).toBe(BookingStatus.EXPIRED);
    });

    it('only offered times: off the slot grid, outside hours or a staff member without the service', async () => {
      for (const startAt of [at('04:37'), at('02:00'), at('13:00')]) {
        const res = await bookOnline(tokens.PRIYA, {
          serviceId: trim,
          staffId: maya,
          startAt: iso(startAt),
        }).expect(409);
        expect(res.body.error.code).toBe('SLOT_UNAVAILABLE');
      }
      await bookOnline(tokens.PRIYA, {
        serviceId: randomUUID(),
        startAt: iso(at('04:30')),
      }).expect(404);
      await bookOnline(tokens.PRIYA, {
        serviceId: trim,
        startAt: '2026-12-10T04:30:00+05:30',
      }).expect(400);
    });

    it('needs a customer account', async () => {
      const res = await http()
        .post(`/public/${SLUG}/bookings`)
        .auth(tokens.OWNER, { type: 'bearer' })
        .set('Idempotency-Key', randomUUID())
        .send({
          serviceId: trim,
          startAt: iso(at('04:30')),
          customer: { name: 'x' },
        })
        .expect(403);
      expect(res.body.error.code).toBe('WRONG_ACCOUNT_TYPE');
      await http()
        .post(`/public/${SLUG}/bookings`)
        .set('Idempotency-Key', randomUUID())
        .send({})
        .expect(401);
    });
  });

  describe('reschedule', () => {
    async function priyaBooking(startAt = at('04:30'), staffId = maya) {
      const res = await bookOnline(tokens.PRIYA, {
        serviceId: trim,
        staffId,
        startAt: iso(startAt),
      }).expect(201);
      return res.body as { id: string; version: number };
    }

    it('moves the booking in one step, bumps the version, audits before/after', async () => {
      const booking = await priyaBooking();
      const res = await as(tokens.RECEPTIONIST)
        .post(`/bookings/${booking.id}/reschedule`, {
          startAt: iso(at('07:10')),
          staffId: ravi,
          version: 0,
        })
        .expect(200);
      expect(res.body).toMatchObject({
        startAt: iso(at('07:10')),
        endAt: iso(at('07:55')),
        staff: { id: ravi },
        version: 1,
      });
      const entry = await admin.auditLog.findFirstOrThrow({
        where: { tenantId, action: 'booking.rescheduled' },
      });
      expect(entry.before).toEqual({
        startAt: iso(at('04:30')),
        endAt: iso(at('05:15')),
        staffId: maya,
      });
      expect(entry.after).toEqual({
        startAt: iso(at('07:10')),
        endAt: iso(at('07:55')),
        staffId: ravi,
      });
    });

    it('a stale version is 409 STALE_BOOKING', async () => {
      const booking = await priyaBooking();
      await as(tokens.OWNER)
        .post(`/bookings/${booking.id}/reschedule`, {
          startAt: iso(at('06:00')),
          version: 0,
        })
        .expect(200);
      const res = await as(tokens.OWNER)
        .post(`/bookings/${booking.id}/reschedule`, {
          startAt: iso(at('07:00')),
          version: 0,
        })
        .expect(409);
      expect(res.body.error.code).toBe('STALE_BOOKING');
    });

    it('onto a taken slot: 409 and the booking is unchanged', async () => {
      const mine = await priyaBooking(at('04:30'));
      await priyaBooking(at('06:00'));
      const res = await as(tokens.OWNER)
        .post(`/bookings/${mine.id}/reschedule`, {
          startAt: iso(at('06:15')),
          version: 0,
        })
        .expect(409);
      expect(['SLOT_TAKEN', 'SLOT_UNAVAILABLE']).toContain(res.body.error.code);
      const after = await admin.booking.findUniqueOrThrow({
        where: { id: mine.id },
      });
      expect(after).toMatchObject({
        startAt: at('04:30'),
        endAt: at('05:15'),
        staffId: maya,
        version: 0,
      });
    });

    it('can overlap its own old time (moving 15 minutes later)', async () => {
      const booking = await priyaBooking(at('04:30'));
      await as(tokens.OWNER)
        .post(`/bookings/${booking.id}/reschedule`, {
          startAt: iso(at('04:45')),
          version: 0,
        })
        .expect(200);
    });

    it('two concurrent reschedules with the same version: one wins, one is STALE', async () => {
      const booking = await priyaBooking(at('04:30'));
      const [a, b] = await Promise.all(
        [at('06:00'), at('07:00')].map((startAt) =>
          as(tokens.OWNER).post(`/bookings/${booking.id}/reschedule`, {
            startAt: iso(startAt),
            version: 0,
          }),
        ),
      );
      expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 409]);
      const loser = a.status === 409 ? a : b;
      expect(loser.body.error.code).toBe('STALE_BOOKING');
    });

    it('the customer moves their own confirmed booking to another offered time', async () => {
      const booking = await priyaBooking();
      const res = await as(tokens.PRIYA)
        .post(`/me/bookings/${booking.id}/reschedule`, {
          startAt: iso(at('09:00')),
          version: 0,
        })
        .expect(200);
      expect(res.body).toMatchObject({
        startAt: iso(at('09:00')),
        version: 1,
        business: { slug: SLUG },
      });
      // Off the grid is fine for members, not for customers.
      const off = await as(tokens.PRIYA)
        .post(`/me/bookings/${booking.id}/reschedule`, {
          startAt: iso(at('09:07')),
          version: 1,
        })
        .expect(409);
      expect(off.body.error.code).toBe('SLOT_UNAVAILABLE');
    });
  });

  describe('staff side', () => {
    it('books a walk-in at any whole minute; Staff only on their own calendar', async () => {
      const res = await as(tokens.RECEPTIONIST)
        .post('/bookings', {
          serviceId: colour,
          staffId: maya,
          startAt: iso(at('04:37')),
          customer: { name: 'Neha', phone: '+919811111111' },
          waiveDeposit: true,
        })
        .expect(201);
      expect(res.body).toMatchObject({
        status: 'CONFIRMED',
        depositWaived: true,
        source: 'STAFF',
        customer: { name: 'Neha', phone: '+919811111111', email: null },
      });

      // The same phone is the same customer.
      const again = await as(tokens.MAYA)
        .post('/bookings', {
          serviceId: trim,
          staffId: maya,
          startAt: iso(at('08:00')),
          customer: { name: 'Neha S', phone: '+919811111111' },
        })
        .expect(201);
      expect(again.body.customer.id).toBe(res.body.customer.id);

      const other = await as(tokens.MAYA)
        .post('/bookings', {
          serviceId: trim,
          staffId: ravi,
          startAt: iso(at('08:00')),
          customerId: res.body.customer.id,
        })
        .expect(403);
      expect(other.body.error.code).toBe('FORBIDDEN');

      // Waiving a deposit is for Receptionist and up.
      await as(tokens.MAYA)
        .post('/bookings', {
          serviceId: colour,
          staffId: maya,
          startAt: iso(at('10:00')),
          customerId: res.body.customer.id,
          waiveDeposit: true,
        })
        .expect(403);
    });

    it('two Staff, same role: own booking 200, the other’s 404 (rule A1)', async () => {
      const booking = await bookOnline(tokens.PRIYA, {
        serviceId: trim,
        staffId: maya,
        startAt: iso(at('04:30')),
      }).expect(201);
      const id = booking.body.id as string;

      await as(tokens.MAYA).get(`/bookings/${id}`).expect(200);
      await as(tokens.RAVI).get(`/bookings/${id}`).expect(404);
      await as(tokens.RAVI).post(`/bookings/${id}/cancel`).expect(404);
      await as(tokens.RECEPTIONIST).get(`/bookings/${id}`).expect(200);

      const range = `/bookings?from=${iso(at('00:00'))}&to=${iso(at('00:00', 1))}`;
      expect(
        (await as(tokens.MAYA).get(range).expect(200)).body.items,
      ).toHaveLength(1);
      expect(
        (await as(tokens.RAVI).get(range).expect(200)).body.items,
      ).toHaveLength(0);
      expect(
        (await as(tokens.OWNER).get(range).expect(200)).body.items[0],
      ).toMatchObject({
        id,
        customer: { name: 'Priya', email: 'priya@example.com' },
      });
    });

    it('lists at most 31 days', async () => {
      const res = await as(tokens.OWNER)
        .get(`/bookings?from=${iso(at('00:00'))}&to=${iso(at('00:00', 32))}`)
        .expect(422);
      expect(res.body.error.code).toBe('INVALID_TIME_RANGE');
    });

    it('cancel frees the time at once; a cancelled booking is read-only', async () => {
      const booking = await bookOnline(tokens.PRIYA, {
        serviceId: trim,
        staffId: maya,
        startAt: iso(at('04:30')),
      }).expect(201);
      const res = await as(tokens.MAYA)
        .post(`/bookings/${booking.body.id}/cancel`, { reason: 'Sick' })
        .expect(200);
      expect(res.body).toMatchObject({
        status: 'CANCELLED',
        cancelReason: 'Sick',
        version: 1,
      });
      await bookOnline(tokens.ARJUN, {
        serviceId: trim,
        staffId: maya,
        startAt: iso(at('04:30')),
      }).expect(201);
      const again = await as(tokens.OWNER)
        .post(`/bookings/${booking.body.id}/cancel`)
        .expect(409);
      expect(again.body.error.code).toBe('BOOKING_NOT_MODIFIABLE');
    });

    it('complete: a confirmed booking that has started; Staff on their own', async () => {
      const started = await seedBooking({
        staffId: maya,
        startAt: addMinutes(new Date(), -30),
        endAt: addMinutes(new Date(), 15),
        status: BookingStatus.CONFIRMED,
      });
      await as(tokens.RAVI)
        .post(`/bookings/${started.id}/complete`)
        .expect(404);
      await as(tokens.RECEPTIONIST)
        .post(`/bookings/${started.id}/complete`)
        .expect(403);
      const res = await as(tokens.MAYA)
        .post(`/bookings/${started.id}/complete`)
        .expect(200);
      expect(res.body.status).toBe('COMPLETED');

      const future = await bookOnline(tokens.PRIYA, {
        serviceId: trim,
        staffId: maya,
        startAt: iso(at('04:30')),
      }).expect(201);
      const early = await as(tokens.OWNER)
        .post(`/bookings/${future.body.id}/complete`)
        .expect(409);
      expect(early.body.error.code).toBe('BOOKING_NOT_STARTED');
    });

    it('past lock: Staff can’t change a booking that ended over 24 h ago; Owner can', async () => {
      const old = await seedBooking({
        staffId: maya,
        startAt: addMinutes(new Date(), -26 * 60),
        endAt: addMinutes(new Date(), -25 * 60),
        status: BookingStatus.CONFIRMED,
      });
      const res = await as(tokens.MAYA)
        .post(`/bookings/${old.id}/cancel`)
        .expect(403);
      expect(res.body.error.code).toBe('PAST_BOOKING_LOCKED');
      await as(tokens.OWNER).post(`/bookings/${old.id}/cancel`).expect(200);
    });

    it('waive-deposit confirms a live hold (Receptionist and up)', async () => {
      const held = await bookOnline(tokens.PRIYA, {
        serviceId: colour,
        staffId: maya,
        startAt: iso(at('06:00')),
      }).expect(201);
      await as(tokens.MAYA)
        .post(`/bookings/${held.body.id}/waive-deposit`)
        .expect(403);
      const res = await as(tokens.RECEPTIONIST)
        .post(`/bookings/${held.body.id}/waive-deposit`)
        .expect(200);
      expect(res.body).toMatchObject({
        status: 'CONFIRMED',
        depositWaived: true,
        holdExpiresAt: null,
      });
      const entry = await admin.auditLog.findFirstOrThrow({
        where: { tenantId, action: 'booking.deposit_waived' },
      });
      expect(entry.after).toEqual({
        status: 'CONFIRMED',
        depositWaived: true,
      });
    });
  });

  describe('/me/bookings', () => {
    it('lists only my bookings, upcoming first, in pages', async () => {
      for (const hhmm of ['06:00', '04:30', '08:00']) {
        await bookOnline(tokens.PRIYA, {
          serviceId: trim,
          staffId: maya,
          startAt: iso(at(hhmm)),
        }).expect(201);
      }
      await bookOnline(tokens.ARJUN, {
        serviceId: trim,
        staffId: ravi,
        startAt: iso(at('04:30')),
      }).expect(201);
      await seedBooking({
        staffId: ravi,
        startAt: addMinutes(new Date(), -120),
        endAt: addMinutes(new Date(), -75),
        status: BookingStatus.COMPLETED,
      });

      const first = await as(tokens.PRIYA)
        .get('/me/bookings?limit=2')
        .expect(200);
      expect(
        first.body.items.map((b: { startAt: string }) => b.startAt),
      ).toEqual([iso(at('04:30')), iso(at('06:00'))]);
      expect(first.body.items[0]).toMatchObject({
        business: { slug: SLUG, name: 'Glow Salon' },
        staff: { displayName: 'Maya' },
        service: { name: 'Trim' },
      });
      const second = await as(tokens.PRIYA)
        .get(`/me/bookings?limit=2&cursor=${first.body.nextCursor}`)
        .expect(200);
      expect(second.body).toMatchObject({
        items: [{ startAt: iso(at('08:00')) }],
        nextCursor: null,
      });
      const past = await as(tokens.PRIYA)
        .get('/me/bookings?when=past')
        .expect(200);
      expect(past.body.items).toEqual([]);

      await as(tokens.PRIYA).get('/me/bookings?cursor=nope').expect(400);
      await as(tokens.OWNER).get('/me/bookings').expect(403);
    });

    it("someone else's booking is a 404", async () => {
      const booking = await bookOnline(tokens.PRIYA, {
        serviceId: trim,
        startAt: iso(at('04:30')),
      }).expect(201);
      await as(tokens.PRIYA).get(`/me/bookings/${booking.body.id}`).expect(200);
      await as(tokens.ARJUN).get(`/me/bookings/${booking.body.id}`).expect(404);
      await as(tokens.ARJUN)
        .post(`/me/bookings/${booking.body.id}/cancel`)
        .expect(404);
    });

    it('cancel: allowed outside the cancellation window, 403 inside it', async () => {
      const booking = await bookOnline(tokens.PRIYA, {
        serviceId: trim,
        startAt: iso(at('04:30')),
      }).expect(201);
      await admin.tenant.update({
        where: { id: tenantId },
        data: { cancellationWindowHours: 168 },
      });
      const late = await as(tokens.PRIYA)
        .post(`/me/bookings/${booking.body.id}/cancel`)
        .expect(403);
      expect(late.body.error.code).toBe('CANCELLATION_WINDOW_PASSED');

      await admin.tenant.update({
        where: { id: tenantId },
        data: { cancellationWindowHours: 24 },
      });
      const res = await as(tokens.PRIYA)
        .post(`/me/bookings/${booking.body.id}/cancel`, {
          reason: 'Plans changed',
        })
        .expect(200);
      expect(res.body.status).toBe('CANCELLED');
      const entry = await admin.auditLog.findFirstOrThrow({
        where: { action: 'booking.cancelled', entityId: booking.body.id },
      });
      expect(entry).toMatchObject({
        actorType: 'CUSTOMER',
        reason: 'Plans changed',
      });
    });
  });

  it('the database itself refuses overlaps on one calendar (booking_no_overlap)', async () => {
    const { isExclusionViolation } =
      await import('../src/shared/database/prisma-errors.js');
    await seedBooking({
      staffId: maya,
      startAt: at('04:30'),
      endAt: at('05:15'),
      status: BookingStatus.CONFIRMED,
    });
    const overlap = {
      staffId: maya,
      startAt: at('05:00'),
      endAt: at('05:45'),
    };
    const error = await seedBooking({
      ...overlap,
      status: BookingStatus.CONFIRMED,
    }).catch((e: unknown) => e);
    expect(isExclusionViolation(error)).toBe(true);
    // Touching ends, other calendars and non-occupying statuses are fine.
    await seedBooking({
      staffId: maya,
      startAt: at('05:15'),
      endAt: at('06:00'),
      status: BookingStatus.CONFIRMED,
    });
    await seedBooking({
      ...overlap,
      staffId: ravi,
      status: BookingStatus.HELD,
      holdExpiresAt: addMinutes(new Date(), 5),
    });
    await seedBooking({ ...overlap, status: BookingStatus.CANCELLED });
  });

  it('the hold sweep marks lapsed holds EXPIRED and leaves live ones', async () => {
    const lapsed = await seedBooking({
      staffId: maya,
      startAt: at('04:30'),
      endAt: at('05:15'),
      status: BookingStatus.HELD,
      holdExpiresAt: addMinutes(new Date(), -1),
    });
    const live = await seedBooking({
      staffId: ravi,
      startAt: at('04:30'),
      endAt: at('05:15'),
      status: BookingStatus.HELD,
      holdExpiresAt: addMinutes(new Date(), 5),
    });
    // Imported here: a top-level import would parse `env` before beforeAll's overrides.
    const { ExpiredHoldsService } =
      await import('../src/modules/bookings/expired-holds.service.js');
    await expect(app.get(ExpiredHoldsService).sweep()).resolves.toEqual({
      expired: 1,
    });
    const rows = await admin.booking.findMany({
      where: { id: { in: [lapsed.id, live.id] } },
      select: { id: true, status: true },
    });
    expect(Object.fromEntries(rows.map((r) => [r.id, r.status]))).toEqual({
      [lapsed.id]: BookingStatus.EXPIRED,
      [live.id]: BookingStatus.HELD,
    });
  });
});
