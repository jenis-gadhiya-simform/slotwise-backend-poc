/**
 * Perf dataset for availability search (F06): one business `perf-salon`
 * with 50 calendars offering one 45 + 15 min service, Mon–Sat 03:30–13:30
 * UTC (09:00–19:00 IST), ~1,000 time-off ranges, a few holidays and ~210k
 * bookings from a year ago to three months ahead, in a realistic mix of
 * statuses (only HELD / CONFIRMED occupy time).
 *
 *   npm run perf:availability:seed     replaces perf-salon in DATABASE_URL's database
 *
 * Never run against production. Runs as the admin role (BYPASSRLS); data is
 * generated in SQL, so it takes seconds.
 */
import pg from 'pg';

try {
  process.loadEnvFile('.env');
} catch {
  // No .env: use the real environment.
}
const { env, isProduction } = await import('../../src/config/env.js');
const { PERF_SLUG } = await import('./perf-constants.js');
if (isProduction) throw new Error('Refusing to seed perf data in production');

const STAFF = 50;
const CUSTOMERS = 1_000;

const client = new pg.Client({
  connectionString: env.DATABASE_URL,
  options: `-c TimeZone=UTC -c role=${env.DATABASE_ADMIN_ROLE}`,
});
await client.connect();
const started = performance.now();

try {
  await client.query('BEGIN');

  // Replace any earlier run.
  const old = await client.query<{ id: string }>(
    'SELECT id FROM tenant WHERE slug = $1',
    [PERF_SLUG],
  );
  if (old.rows[0]) {
    const id = old.rows[0].id;
    for (const table of [
      'booking',
      'customer',
      'time_off',
      'holiday',
      'working_hours',
      'staff_service',
      'service',
      'staff',
    ]) {
      await client.query(`DELETE FROM "${table}" WHERE tenant_id = $1`, [id]);
    }
    await client.query('DELETE FROM tenant WHERE id = $1', [id]);
  }

  const {
    rows: [tenant],
  } = await client.query<{ id: string }>(
    `INSERT INTO tenant (id, slug, name, updated_at)
     VALUES (gen_random_uuid(), $1, 'Perf Salon', now()) RETURNING id`,
    [PERF_SLUG],
  );
  const tenantId = tenant.id;

  await client.query(
    `INSERT INTO staff (id, tenant_id, display_name, updated_at)
     SELECT gen_random_uuid(), $1, 'Stylist ' || n, now()
     FROM generate_series(1, $2) AS n`,
    [tenantId, STAFF],
  );
  const {
    rows: [service],
  } = await client.query<{ id: string }>(
    `INSERT INTO service (id, tenant_id, name, duration_min, buffer_after_min, price_minor, updated_at)
     VALUES (gen_random_uuid(), $1, 'Haircut', 45, 15, 50000, now()) RETURNING id`,
    [tenantId],
  );
  await client.query(
    `INSERT INTO staff_service (tenant_id, staff_id, service_id)
     SELECT $1, id, $2 FROM staff WHERE tenant_id = $1`,
    [tenantId, service.id],
  );

  // Mon–Sat 03:30 UTC + 600 min.
  await client.query(
    `INSERT INTO working_hours (id, tenant_id, staff_id, weekday, start_time, duration_min)
     SELECT gen_random_uuid(), $1, s.id, wd, time '03:30', 600
     FROM staff s, generate_series(1, 6) AS wd
     WHERE s.tenant_id = $1`,
    [tenantId],
  );

  // ~20 days off per calendar over the period.
  await client.query(
    `INSERT INTO time_off (id, tenant_id, staff_id, starts_at, ends_at, updated_at)
     SELECT gen_random_uuid(), $1, s.id, d, d + interval '1 day', now()
     FROM staff s,
          LATERAL (SELECT date_trunc('day', now()) + (floor(random() * 455) - 365) * interval '1 day' + interval '18 hours 30 minutes' AS d
                   FROM generate_series(1, 20)) AS x
     WHERE s.tenant_id = $1`,
    [tenantId],
  );

  // Local (IST) days as 18:30Z → 18:30Z, one every ~2 months.
  await client.query(
    `INSERT INTO holiday (id, tenant_id, name, starts_at, ends_at, updated_at)
     SELECT gen_random_uuid(), $1, 'Holiday ' || n, d, d + interval '1 day', now()
     FROM generate_series(1, 8) AS n,
          LATERAL (SELECT date_trunc('day', now()) + (n * 57 - 365) * interval '1 day' - interval '5 hours 30 minutes' AS d) AS x`,
    [tenantId],
  );

  const customers = await client.query<{ id: string }>(
    `INSERT INTO customer (id, tenant_id, name, updated_at)
     SELECT gen_random_uuid(), $1, 'Customer ' || n, now()
     FROM generate_series(1, $2) AS n RETURNING id`,
    [tenantId, CUSTOMERS],
  );

  // Hourly appointments 03:30–12:30 UTC on Mon–Sat, from 400 days ago to
  // 90 days ahead (50 × ~421 days × 10 ≈ 210k bookings); the
  // status mix decides which occupy time. Each is 60 min (45 + 15 buffer), so a calendar never overlaps.
  await client.query(
    `INSERT INTO booking (id, tenant_id, staff_id, service_id, customer_id, start_at, end_at,
                          status, hold_expires_at, price_minor, deposit_minor, source, updated_at)
     SELECT gen_random_uuid(), $1, s.id, $2,
            ($3::uuid[])[1 + floor(random() * cardinality($3::uuid[]))::int], t, t + interval '60 minutes',
            st.status::booking_status,
            CASE WHEN st.status = 'HELD' THEN now() + (random() * 20 - 10) * interval '1 minute' END,
            50000, 0, 'ONLINE', now()
     FROM staff s
     CROSS JOIN generate_series(date_trunc('day', now()) - interval '400 days',
                                date_trunc('day', now()) + interval '90 days', interval '1 day') AS d
     CROSS JOIN generate_series(0, 9) AS h
     CROSS JOIN LATERAL (SELECT d + interval '3 hours 30 minutes' + h * interval '1 hour' AS t) AS slot
     -- Referencing slot.t makes the subquery correlated: random() per row, not once.
     CROSS JOIN LATERAL (SELECT random() AS r, slot.t AS _t) AS rnd
     CROSS JOIN LATERAL (
       SELECT CASE
         WHEN t < now() THEN
           CASE WHEN r < 0.70 THEN 'COMPLETED' WHEN r < 0.82 THEN 'CANCELLED'
                WHEN r < 0.87 THEN 'NO_SHOW' WHEN r < 0.92 THEN 'EXPIRED' ELSE 'CONFIRMED' END
         ELSE
           CASE WHEN r < 0.75 THEN 'CONFIRMED' WHEN r < 0.80 THEN 'HELD'
                WHEN r < 0.90 THEN 'CANCELLED' ELSE 'EXPIRED' END
       END AS status
     ) AS st
     WHERE s.tenant_id = $1
       AND extract(isodow FROM d) <= 6`,
    [tenantId, service.id, customers.rows.map((c) => c.id)],
  );

  await client.query('COMMIT');
  await client.query(
    'ANALYZE booking, customer, time_off, holiday, working_hours, staff, staff_service, service',
  );

  const counts = await client.query<{ total: string; occupying: string }>(
    `SELECT count(*) AS total,
            count(*) FILTER (WHERE status IN ('HELD', 'CONFIRMED')) AS occupying
     FROM booking WHERE tenant_id = $1`,
    [tenantId],
  );
  const elapsed = ((performance.now() - started) / 1000).toFixed(1);
  console.log(
    `perf-salon ${tenantId}: ${STAFF} staff, ${counts.rows[0].total} bookings ` +
      `(${counts.rows[0].occupying} HELD/CONFIRMED), service ${service.id} — ${elapsed}s`,
  );
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  await client.end();
}
