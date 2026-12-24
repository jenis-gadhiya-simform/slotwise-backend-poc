import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { TenantStatus } from '../src/generated/prisma/client.js';
import type { AdminPrismaService } from '../src/shared/database/prisma.service.js';
import { createTestApp, resetDatabase } from './support/auth-app.js';

// Requires `docker compose up -d`. GET /public: the business directory.
describe('Public business directory (e2e)', () => {
  let app: NestExpressApplication;
  let admin: AdminPrismaService;
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    process.env.QUEUE_PREFIX = `e2e-directory-${process.pid}`;
    ({ app, admin } = await createTestApp());
    await resetDatabase(admin);
    await admin.tenant.createMany({
      data: [
        {
          slug: 'urban-cuts',
          name: 'Urban Cuts',
          city: 'Pune',
          phone: '+919876543210',
        },
        {
          slug: 'glow-salon',
          name: 'Glow Salon',
          city: 'Ahmedabad',
          address: '12 CG Road',
        },
        { slug: 'blue-spa', name: 'Blue Spa', city: null },
        { slug: 'zen-studio', name: 'Zen Studio', city: 'Ahmedabad' },
        {
          slug: 'closed-co',
          name: 'Closed Co',
          city: 'Pune',
          status: TenantStatus.SUSPENDED,
        },
      ],
    });
  });

  afterAll(async () => {
    await resetDatabase(admin);
    await app.close();
  });

  it('lists active businesses by name with public fields only, no sign-in', async () => {
    const res = await http().get('/public').expect(200);
    expect(res.body).toEqual({
      items: [
        { slug: 'blue-spa', name: 'Blue Spa', city: null },
        { slug: 'glow-salon', name: 'Glow Salon', city: 'Ahmedabad' },
        { slug: 'urban-cuts', name: 'Urban Cuts', city: 'Pune' },
        { slug: 'zen-studio', name: 'Zen Studio', city: 'Ahmedabad' },
      ],
      nextCursor: null,
    });
  });

  it('searches name or city, case-insensitively', async () => {
    const byCity = await http()
      .get('/public')
      .query({ q: 'ahmed' })
      .expect(200);
    expect(byCity.body.items.map((t: { slug: string }) => t.slug)).toEqual([
      'glow-salon',
      'zen-studio',
    ]);

    const byName = await http().get('/public').query({ q: 'CUTS' }).expect(200);
    expect(byName.body.items.map((t: { slug: string }) => t.slug)).toEqual([
      'urban-cuts',
    ]);

    // Suspended businesses never match.
    const pune = await http().get('/public').query({ q: 'pune' }).expect(200);
    expect(pune.body.items.map((t: { slug: string }) => t.slug)).toEqual([
      'urban-cuts',
    ]);
  });

  it('pages with nextCursor until the end', async () => {
    const slugs: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const res = await http()
        .get('/public')
        .query({ limit: 3, ...(cursor && { cursor }) })
        .expect(200);
      slugs.push(...res.body.items.map((t: { slug: string }) => t.slug));
      cursor = res.body.nextCursor ?? undefined;
      if (!cursor) break;
    }
    expect(slugs).toEqual([
      'blue-spa',
      'glow-salon',
      'urban-cuts',
      'zen-studio',
    ]);
  });

  it('validates the query', async () => {
    await http().get('/public').query({ limit: 0 }).expect(400);
    await http().get('/public').query({ limit: 51 }).expect(400);
    await http().get('/public').query({ cursor: 'not-a-uuid' }).expect(400);
    await http()
      .get('/public')
      .query({ q: 'x'.repeat(101) })
      .expect(400);
  });

  it('still serves a business page by slug', async () => {
    await http().get('/public/glow-salon').expect(200);
  });
});
