import type { InMemoryMailTransport } from '@nestjs/mail';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import type {
  AdminPrismaService,
  PrismaService,
} from '../src/shared/database/prisma.service.js';
import {
  createActiveUser,
  createTestApp,
  resetDatabase,
  tokenFromMail,
} from './support/auth-app.js';

// Requires `docker compose up -d` (Postgres + Redis). Mail is captured in memory.
describe('Catalog & schedules (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let admin: AdminPrismaService;
  let mails: InMemoryMailTransport;
  const http = () => request(app.getHttpServer());

  const PASSWORD = 'correct horse battery';
  const ADMIN_EMAIL = 'admin@slotwise.local';
  const UNKNOWN_ID = '01937a1e-0000-7000-8000-000000000000';

  beforeAll(async () => {
    process.env.QUEUE_PREFIX = `e2e-catalog-${process.pid}`;
    process.env.AUTH_THROTTLE_LIMIT = '1000';
    process.env.MEMBER_INVITE_LIMIT = '1000';
    ({ app, prisma, admin, mails } = await createTestApp());
  });

  afterAll(async () => {
    await resetDatabase(admin);
    await app.close();
  });

  async function login(email: string): Promise<string> {
    const res = await http()
      .post('/auth/staff/login')
      .send({ email, password: PASSWORD })
      .expect(200);
    return res.body.accessToken as string;
  }

  async function completeSetup(email: string) {
    const token = await tokenFromMail(mails, email);
    await http()
      .post('/auth/account-setup')
      .send({ token, password: PASSWORD })
      .expect(200);
    return login(email);
  }

  const as = (token: string) => {
    const withAuth = <T extends request.Test>(req: T) =>
      req.auth(token, { type: 'bearer' });
    return {
      get: (path: string) => withAuth(http().get(path)),
      post: (path: string, body: object = {}) =>
        withAuth(http().post(path).send(body)),
      put: (path: string, body: object) =>
        withAuth(http().put(path).send(body)),
      patch: (path: string, body: object) =>
        withAuth(http().patch(path).send(body)),
      delete: (path: string) => withAuth(http().delete(path)),
    };
  };

  interface Business {
    tenantId: string;
    owner: string;
    manager: string;
    desk: { token: string; staffId: string };
    maya: { token: string; staffId: string };
    ravi: { token: string; staffId: string };
  }

  async function addMember(
    owner: string,
    body: { email: string; name: string; role: string; bookable?: boolean },
  ) {
    const res = await as(owner).post('/members', body).expect(201);
    const token = await completeSetup(body.email);
    return { token, staffId: res.body.member.staffId as string };
  }

  /** A business with an Owner, a Manager, a bookable Receptionist and two Staff. */
  async function onboard(slug: string): Promise<Business> {
    const adminToken = await login(ADMIN_EMAIL);
    const res = await as(adminToken)
      .post('/admin/tenants', {
        name: slug,
        slug,
        owner: { email: `owner@${slug}.example`, name: 'Owner' },
      })
      .expect(201);
    const owner = await completeSetup(`owner@${slug}.example`);
    const manager = await addMember(owner, {
      email: `manager@${slug}.example`,
      name: 'Neha',
      role: 'MANAGER',
    });
    const desk = await addMember(owner, {
      email: `desk@${slug}.example`,
      name: 'Kabir',
      role: 'RECEPTIONIST',
      bookable: true,
    });
    const maya = await addMember(owner, {
      email: `maya@${slug}.example`,
      name: 'Maya',
      role: 'STAFF',
    });
    const ravi = await addMember(owner, {
      email: `ravi@${slug}.example`,
      name: 'Ravi',
      role: 'STAFF',
    });
    return {
      tenantId: res.body.tenant.id as string,
      owner,
      manager: manager.token,
      desk,
      maya,
      ravi,
    };
  }

  let glow: Business;
  let urban: Business;

  // One setup for the file: onboarding is slow (emails, password hashing).
  beforeAll(async () => {
    await resetDatabase(admin);
    await createActiveUser(prisma, {
      email: ADMIN_EMAIL,
      password: PASSWORD,
      admin: true,
    });
    glow = await onboard('glow-salon');
    urban = await onboard('urban-cuts');
  });

  beforeEach(async () => {
    await admin.staffService.deleteMany();
    await admin.workingHours.deleteMany();
    await admin.timeOff.deleteMany();
    await admin.holiday.deleteMany();
    await admin.service.deleteMany();
  });

  const haircut = {
    name: 'Haircut',
    durationMin: 45,
    bufferAfterMin: 10,
    priceMinor: 50_000,
    depositMinor: 10_000,
  };

  describe('services', () => {
    it('Owner and Manager create and change services; every member reads them', async () => {
      const created = await as(glow.owner)
        .post('/services', haircut)
        .expect(201);
      expect(created.body).toEqual({
        id: expect.any(String),
        ...haircut,
        active: true,
      });
      const id = created.body.id as string;

      await as(glow.manager)
        .patch(`/services/${id}`, { priceMinor: 60_000 })
        .expect(200)
        .expect((res) => expect(res.body.priceMinor).toBe(60_000));

      for (const token of [glow.desk.token, glow.maya.token]) {
        const list = await as(token).get('/services').expect(200);
        expect(list.body.items).toEqual([
          expect.objectContaining({ id, priceMinor: 60_000 }),
        ]);
        await as(token).get(`/services/${id}`).expect(200);
      }

      const audit = await admin.auditLog.findMany({
        where: { entityId: id },
        orderBy: { createdAt: 'asc' },
      });
      expect(audit.map((a) => [a.action, a.after])).toEqual([
        ['service.created', expect.objectContaining({ priceMinor: 50_000 })],
        ['service.updated', { priceMinor: 60_000 }],
      ]);
    });

    it('Receptionist and Staff cannot change the catalog (403)', async () => {
      for (const token of [glow.desk.token, glow.maya.token]) {
        await as(token)
          .post('/services', haircut)
          .expect(403)
          .expect((res) => expect(res.body.error.code).toBe('FORBIDDEN'));
      }
    });

    it('money is integer paise only: a float price is a 400', async () => {
      const res = await as(glow.owner)
        .post('/services', { ...haircut, priceMinor: 199.99 })
        .expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      await as(glow.owner)
        .post('/services', { ...haircut, priceMinor: '50000' })
        .expect(400);
      await as(glow.owner)
        .post('/services', { ...haircut, durationMin: 10 })
        .expect(400);
    });

    it('deposit more than the price → 422 DEPOSIT_EXCEEDS_PRICE, on create and on update', async () => {
      await as(glow.owner)
        .post('/services', { ...haircut, depositMinor: 50_001 })
        .expect(422)
        .expect((res) =>
          expect(res.body.error.code).toBe('DEPOSIT_EXCEEDS_PRICE'),
        );
      const { body } = await as(glow.owner)
        .post('/services', haircut)
        .expect(201);
      await as(glow.owner)
        .patch(`/services/${body.id}`, { priceMinor: 5_000 })
        .expect(422)
        .expect((res) =>
          expect(res.body.error.code).toBe('DEPOSIT_EXCEEDS_PRICE'),
        );
    });

    it('DELETE deactivates; the service moves to ?active=false', async () => {
      const { body } = await as(glow.owner)
        .post('/services', haircut)
        .expect(201);
      await as(glow.owner).delete(`/services/${body.id}`).expect(204);
      await as(glow.owner).delete(`/services/${body.id}`).expect(204);
      expect(
        (await as(glow.owner).get('/services').expect(200)).body.items,
      ).toEqual([]);
      const inactive = await as(glow.owner)
        .get('/services?active=false')
        .expect(200);
      expect(inactive.body.items).toEqual([
        expect.objectContaining({ id: body.id, active: false }),
      ]);
    });

    it("another business's service is a 404", async () => {
      const { body } = await as(urban.owner)
        .post('/services', haircut)
        .expect(201);
      await as(glow.owner).get(`/services/${body.id}`).expect(404);
      await as(glow.owner)
        .patch(`/services/${body.id}`, { name: 'X' })
        .expect(404);
      await as(glow.owner).delete(`/services/${body.id}`).expect(404);
    });
  });

  describe('staff services', () => {
    it('Owner/Manager replace the services a calendar offers', async () => {
      const a = (await as(glow.owner).post('/services', haircut).expect(201))
        .body;
      const b = (
        await as(glow.owner)
          .post('/services', {
            ...haircut,
            name: 'Beard trim',
            depositMinor: 0,
          })
          .expect(201)
      ).body;

      const path = `/staff/${glow.maya.staffId}/services`;
      const res = await as(glow.manager)
        .put(path, { serviceIds: [a.id, b.id] })
        .expect(200);
      expect(res.body.items.map((s: { name: string }) => s.name)).toEqual([
        'Beard trim',
        'Haircut',
      ]);
      await as(glow.manager)
        .put(path, { serviceIds: [b.id] })
        .expect(200);
      const read = await as(glow.maya.token).get(path).expect(200);
      expect(read.body.items.map((s: { id: string }) => s.id)).toEqual([b.id]);

      await as(glow.maya.token).put(path, { serviceIds: [] }).expect(403);
    });

    it('unknown, inactive or foreign services and calendars → 404', async () => {
      const own = (await as(glow.owner).post('/services', haircut).expect(201))
        .body;
      const foreign = (
        await as(urban.owner).post('/services', haircut).expect(201)
      ).body;
      const path = `/staff/${glow.maya.staffId}/services`;

      await as(glow.owner)
        .put(path, { serviceIds: [foreign.id] })
        .expect(404);
      await as(glow.owner)
        .put(path, { serviceIds: [UNKNOWN_ID] })
        .expect(404);
      await as(glow.owner).delete(`/services/${own.id}`).expect(204);
      await as(glow.owner)
        .put(path, { serviceIds: [own.id] })
        .expect(404);
      await as(glow.owner)
        .put(`/staff/${urban.maya.staffId}/services`, { serviceIds: [] })
        .expect(404);
      await as(glow.owner)
        .put(path, { serviceIds: [own.id, own.id] })
        .expect(400);
    });
  });

  describe('working hours', () => {
    // Mon–Fri 09:00–17:00 IST, plus Monday 04:00–07:00 IST, which is
    // Sunday 22:30 UTC + 180 min: it runs past UTC midnight into Monday.
    const week = [
      { weekday: 7, startTime: '22:30', durationMin: 180 },
      ...[1, 2, 3, 4, 5].map((weekday) => ({
        weekday,
        startTime: '03:30',
        durationMin: 480,
      })),
    ];

    it('PUT replaces the week atomically; GET returns it in UTC', async () => {
      const path = `/staff/${glow.maya.staffId}/working-hours`;
      const res = await as(glow.owner).put(path, { items: week }).expect(200);
      expect(res.body.items).toHaveLength(6);
      expect(res.body.items[0]).toEqual({
        id: expect.any(String),
        weekday: 1,
        startTime: '03:30',
        durationMin: 480,
        validFrom: null,
        validTo: null,
      });
      expect(res.body.items.at(-1)).toMatchObject({
        weekday: 7,
        startTime: '22:30',
        durationMin: 180,
      });

      await as(glow.owner)
        .put(path, {
          items: [
            {
              weekday: 1,
              startTime: '04:30',
              durationMin: 240,
              validFrom: '2026-12-01T00:00:00Z',
            },
          ],
        })
        .expect(200);
      const read = await as(glow.maya.token).get(path).expect(200);
      expect(read.body.items).toEqual([
        expect.objectContaining({
          startTime: '04:30',
          validFrom: '2026-12-01T00:00:00.000Z',
        }),
      ]);

      const audit = await admin.auditLog.findMany({
        where: {
          action: 'staff.working_hours_replaced',
          entityId: glow.maya.staffId,
        },
      });
      expect(audit).toHaveLength(2);
    });

    it('overlapping rows → 422 WORKING_HOURS_OVERLAP, including the Sunday → Monday wrap', async () => {
      const path = `/staff/${glow.maya.staffId}/working-hours`;
      await as(glow.owner).put(path, { items: week }).expect(200);

      const res = await as(glow.owner)
        .put(path, {
          items: [...week, { weekday: 1, startTime: '00:30', durationMin: 30 }],
        })
        .expect(422);
      expect(res.body.error.code).toBe('WORKING_HOURS_OVERLAP');

      // Nothing changed.
      const read = await as(glow.owner).get(path).expect(200);
      expect(read.body.items).toHaveLength(6);
    });

    it('validates rows: HH:MM, weekday 1..7, duration 1..1440, UTC validity', async () => {
      const path = `/staff/${glow.maya.staffId}/working-hours`;
      for (const row of [
        { weekday: 0, startTime: '03:30', durationMin: 60 },
        { weekday: 1, startTime: '3:30', durationMin: 60 },
        { weekday: 1, startTime: '03:30', durationMin: 1441 },
        {
          weekday: 1,
          startTime: '03:30',
          durationMin: 60,
          validFrom: '2026-12-01T00:00:00',
        },
      ]) {
        await as(glow.owner)
          .put(path, { items: [row] })
          .expect(400);
      }
    });

    it('a Staff member manages their own hours; another calendar is a 404', async () => {
      await as(glow.maya.token)
        .put(`/staff/${glow.maya.staffId}/working-hours`, { items: week })
        .expect(200);
      for (const req of [
        as(glow.maya.token).get(`/staff/${glow.ravi.staffId}/working-hours`),
        as(glow.maya.token).put(`/staff/${glow.ravi.staffId}/working-hours`, {
          items: [],
        }),
      ]) {
        await req.expect(404);
      }
    });

    it('a Receptionist reads any calendar, changes only their own (403 otherwise)', async () => {
      await as(glow.desk.token)
        .get(`/staff/${glow.maya.staffId}/working-hours`)
        .expect(200);
      await as(glow.desk.token)
        .put(`/staff/${glow.maya.staffId}/working-hours`, { items: [] })
        .expect(403);
      await as(glow.desk.token)
        .put(`/staff/${glow.desk.staffId}/working-hours`, { items: week })
        .expect(200);
    });

    it("another business's calendar or an unknown id is a 404", async () => {
      await as(glow.owner)
        .get(`/staff/${urban.maya.staffId}/working-hours`)
        .expect(404);
      await as(glow.owner)
        .put(`/staff/${UNKNOWN_ID}/working-hours`, { items: [] })
        .expect(404);
    });
  });

  describe('time off', () => {
    const doctor = {
      startsAt: '2026-12-10T08:30:00Z',
      endsAt: '2026-12-10T11:30:00Z',
      reason: 'Doctor',
    };

    it('create, list, change and delete — by the staff member themself', async () => {
      const path = `/staff/${glow.maya.staffId}/time-off`;
      const created = await as(glow.maya.token).post(path, doctor).expect(201);
      expect(created.body).toEqual({
        id: expect.any(String),
        staffId: glow.maya.staffId,
        startsAt: '2026-12-10T08:30:00.000Z',
        endsAt: '2026-12-10T11:30:00.000Z',
        reason: 'Doctor',
      });
      const id = created.body.id as string;

      const inRange = await as(glow.owner)
        .get(`${path}?from=2026-12-10T00:00:00Z&to=2026-12-11T00:00:00Z`)
        .expect(200);
      expect(inRange.body.items).toHaveLength(1);
      const outOfRange = await as(glow.owner)
        .get(`${path}?from=2026-12-10T11:30:00Z`)
        .expect(200);
      expect(outOfRange.body.items).toEqual([]);

      await as(glow.manager)
        .patch(`${path}/${id}`, { endsAt: '2026-12-10T12:00:00Z' })
        .expect(200)
        .expect((res) =>
          expect(res.body.endsAt).toBe('2026-12-10T12:00:00.000Z'),
        );
      await as(glow.maya.token).delete(`${path}/${id}`).expect(204);
      await as(glow.maya.token).delete(`${path}/${id}`).expect(404);

      const audit = await admin.auditLog.findMany({
        where: { entityId: id },
        orderBy: { createdAt: 'asc' },
      });
      expect(audit.map((a) => a.action)).toEqual([
        'time_off.created',
        'time_off.updated',
        'time_off.deleted',
      ]);
    });

    it('instants without Z are a 400', async () => {
      const res = await as(glow.owner)
        .post(`/staff/${glow.maya.staffId}/time-off`, {
          startsAt: '2026-12-01T09:00:00',
          endsAt: '2026-12-01T10:00:00Z',
        })
        .expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      await as(glow.owner)
        .post(`/staff/${glow.maya.staffId}/time-off`, {
          startsAt: '2026-12-01T09:00:00+05:30',
          endsAt: '2026-12-01T10:00:00Z',
        })
        .expect(400);
    });

    it('endsAt must be after startsAt and within 90 days → 422 INVALID_TIME_RANGE', async () => {
      const path = `/staff/${glow.maya.staffId}/time-off`;
      for (const body of [
        { startsAt: doctor.startsAt, endsAt: doctor.startsAt },
        { startsAt: doctor.endsAt, endsAt: doctor.startsAt },
        { startsAt: '2026-12-01T00:00:00Z', endsAt: '2027-03-02T00:00:00Z' },
      ]) {
        await as(glow.owner)
          .post(path, body)
          .expect(422)
          .expect((res) =>
            expect(res.body.error.code).toBe('INVALID_TIME_RANGE'),
          );
      }
      const { body } = await as(glow.owner).post(path, doctor).expect(201);
      await as(glow.owner)
        .patch(`${path}/${body.id}`, { endsAt: '2026-12-10T08:00:00Z' })
        .expect(422);
    });

    it("Staff can't see another calendar's time off (404); a time-off id under another calendar is a 404", async () => {
      const mayaPath = `/staff/${glow.maya.staffId}/time-off`;
      const { body } = await as(glow.owner).post(mayaPath, doctor).expect(201);

      await as(glow.ravi.token).get(mayaPath).expect(404);
      await as(glow.ravi.token).post(mayaPath, doctor).expect(404);
      await as(glow.ravi.token).delete(`${mayaPath}/${body.id}`).expect(404);
      await as(glow.owner)
        .delete(`/staff/${glow.ravi.staffId}/time-off/${body.id}`)
        .expect(404);
      await as(urban.owner)
        .get(`/staff/${glow.maya.staffId}/time-off`)
        .expect(404);
    });
  });

  describe('holidays', () => {
    // "26 Jan" in India, sent by the frontend as that local day in UTC.
    const republicDay = {
      name: 'Republic Day',
      startsAt: '2026-01-25T18:30:00Z',
      endsAt: '2026-01-26T18:30:00Z',
    };

    it('Owner/Manager add a holiday as a UTC range across two UTC dates; every member reads it', async () => {
      const created = await as(glow.manager)
        .post('/holidays', republicDay)
        .expect(201);
      expect(created.body).toEqual({
        id: expect.any(String),
        name: 'Republic Day',
        startsAt: '2026-01-25T18:30:00.000Z',
        endsAt: '2026-01-26T18:30:00.000Z',
      });

      // Overlap filter is half-open: a range ending at 18:30Z doesn't include it.
      const before = await as(glow.maya.token)
        .get('/holidays?from=2026-01-25T00:00:00Z&to=2026-01-25T18:30:00Z')
        .expect(200);
      expect(before.body.items).toEqual([]);
      const on26th = await as(glow.maya.token)
        .get('/holidays?from=2026-01-26T00:00:00Z&to=2026-01-27T00:00:00Z')
        .expect(200);
      expect(on26th.body.items).toHaveLength(1);

      await as(glow.owner)
        .patch(`/holidays/${created.body.id}`, { name: 'Gantantra Diwas' })
        .expect(200);
      await as(glow.owner).delete(`/holidays/${created.body.id}`).expect(204);
      expect(
        (await as(glow.owner).get('/holidays').expect(200)).body.items,
      ).toEqual([]);
    });

    it('Receptionist and Staff cannot change holidays (403); other businesses never see them', async () => {
      await as(glow.desk.token).post('/holidays', republicDay).expect(403);
      await as(glow.maya.token).post('/holidays', republicDay).expect(403);

      const { body } = await as(glow.owner)
        .post('/holidays', republicDay)
        .expect(201);
      expect(
        (await as(urban.owner).get('/holidays').expect(200)).body.items,
      ).toEqual([]);
      await as(urban.owner).delete(`/holidays/${body.id}`).expect(404);
    });

    it('validates the range: Z only, end after start', async () => {
      await as(glow.owner)
        .post('/holidays', { ...republicDay, startsAt: '2026-01-26T00:00:00' })
        .expect(400);
      await as(glow.owner)
        .post('/holidays', { ...republicDay, endsAt: republicDay.startsAt })
        .expect(422);
    });
  });
});
