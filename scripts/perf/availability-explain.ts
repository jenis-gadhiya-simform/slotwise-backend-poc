/**
 * Plans and latency for availability search (F06) on the perf dataset
 * (`npm run perf:availability:seed` first). Prints:
 *
 * - `EXPLAIN (ANALYZE, BUFFERS)` for 1 calendar × 7 days with the GiST
 *   indexes dropped (inside a rolled-back transaction) and with them;
 * - p50 / p95 / max of the uncached query (1 calendar × 7 days, and all 50
 *   calendars × 7 days) as the app role under RLS, like the API runs it;
 * - with `--base-url http://localhost:3000`, the same through HTTP. The
 *   global rate limit applies: keep `--runs` under THROTTLE_LIMIT per minute.
 *
 *   npm run perf:availability [-- --runs 300 --base-url http://localhost:3000]
 */
import { parseArgs } from 'node:util';
import { UTCDate } from '@date-fns/utc';
import { addDays, addWeeks, startOfISOWeek, subMinutes } from 'date-fns';
import pg from 'pg';

try {
  process.loadEnvFile('.env');
} catch {
  // No .env: use the real environment.
}
const { values: args } = parseArgs({
  options: {
    runs: { type: 'string', default: '200' },
    'base-url': { type: 'string' },
  },
});
const RUNS = Number(args.runs);

const { env } = await import('../../src/config/env.js');
const { availabilitySql } =
  await import('../../src/modules/availability/repositories/availability.repository.js');
const { PERF_SLUG } = await import('./perf-constants.js');
type Query = Parameters<typeof availabilitySql>[0];

// Connects as the database owner (to drop indexes for the "before" plan);
// every measured query runs under `SET LOCAL ROLE` app role + tenant.
const client = new pg.Client({
  connectionString: env.DATABASE_URL,
  options: '-c TimeZone=UTC',
});
await client.connect();

const tenant = (
  await client.query<{
    id: string;
    slot_step_min: number;
    min_notice_min: number;
    max_horizon_days: number;
  }>(
    `SELECT id, slot_step_min, min_notice_min, max_horizon_days FROM tenant WHERE slug = $1`,
    [PERF_SLUG],
  )
).rows[0];
if (!tenant)
  throw new Error('No perf-salon: run npm run perf:availability:seed');
await client.query(`SELECT set_config('app.tenant_id', $1, false)`, [
  tenant.id,
]);
const service = (
  await client.query<{
    id: string;
    duration_min: number;
    buffer_after_min: number;
  }>(
    `SELECT id, duration_min, buffer_after_min FROM service WHERE tenant_id = $1 LIMIT 1`,
    [tenant.id],
  )
).rows[0];
const serviceId = service.id;
const staffIds = (
  await client.query<{ id: string }>(
    `SELECT id FROM staff WHERE tenant_id = $1 ORDER BY id`,
    [tenant.id],
  )
).rows.map((r) => r.id);

/** An IST week as UTC instants: Monday 00:00 IST = Sunday 18:30Z. */
function istWeek(weeksAhead: number) {
  const from = subMinutes(
    startOfISOWeek(addWeeks(new UTCDate(), weeksAhead)),
    330,
  );
  return {
    from: new Date(from.getTime()),
    to: new Date(addDays(from, 7).getTime()),
  };
}

function query(staffId: string | null, weeksAhead: number): Query {
  return {
    tenantId: tenant.id,
    serviceId,
    staffId,
    durationMin: service.duration_min,
    bufferAfterMin: service.buffer_after_min,
    ...istWeek(weeksAhead),
    now: new Date(),
    slotStepMin: tenant.slot_step_min,
    minNoticeMin: tenant.min_notice_min,
    maxHorizonDays: tenant.max_horizon_days,
  };
}

async function asApp<T>(fn: () => Promise<T>, rollback = false): Promise<T> {
  await client.query('BEGIN');
  try {
    await client.query(`SET LOCAL ROLE ${env.DATABASE_APP_ROLE}`);
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
      tenant.id,
    ]);
    return await fn();
  } finally {
    await client.query(rollback ? 'ROLLBACK' : 'COMMIT');
  }
}

async function explain(q: Query): Promise<string> {
  const sql = availabilitySql(q);
  if (!sql) throw new Error('Empty window');
  const res = await client.query<{ 'QUERY PLAN': string }>(
    `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${sql.text}`,
    sql.values,
  );
  return res.rows.map((r) => r['QUERY PLAN']).join('\n');
}

function percentiles(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p: number) =>
    sorted[
      Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)
    ];
  return `p50 ${at(50).toFixed(1)} ms · p95 ${at(95).toFixed(1)} ms · max ${sorted.at(-1)!.toFixed(1)} ms`;
}

const one = query(staffIds[0], 2);
console.log(
  `# perf-salon: ${staffIds.length} calendars; window ${one.from.toISOString()} → ${one.to.toISOString()}\n`,
);

// "Before": the GiST indexes dropped inside a transaction that rolls back.
await client.query('BEGIN');
await client.query('DROP INDEX booking_busy_idx');
await client.query('DROP INDEX time_off_staff_range_idx');
await client.query(`SET LOCAL ROLE ${env.DATABASE_APP_ROLE}`);
await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant.id]);
console.log(
  '## Before (no GiST indexes)\n```\n' + (await explain(one)) + '\n```\n',
);
await client.query('ROLLBACK');

// Warm the cache once, then the plan with indexes.
await asApp(() => explain(one));
console.log('## After\n```\n' + (await asApp(() => explain(one))) + '\n```\n');

async function timeSql(label: string, makeQuery: (i: number) => Query) {
  const samples: number[] = [];
  let slots = 0;
  for (let i = 0; i < RUNS; i++) {
    const q = makeQuery(i);
    const sql = availabilitySql(q)!;
    const t0 = performance.now();
    const res = await asApp(() => client.query(sql.text, sql.values));
    samples.push(performance.now() - t0);
    slots += res.rowCount ?? 0;
  }
  console.log(
    `- ${label}: ${percentiles(samples)} (${RUNS} runs, avg ${Math.round(slots / RUNS)} slots)`,
  );
}

console.log('## Latency (SQL, app role + RLS, uncached)\n');
await timeSql('1 calendar × 7 days', (i) =>
  query(staffIds[i % staffIds.length], 1 + (i % 12)),
);
await timeSql('50 calendars × 7 days', (i) => query(null, 1 + (i % 12)));

if (args['base-url']) {
  console.log('\n## Latency (HTTP)\n');
  const samples: number[] = [];
  for (let i = 0; i < RUNS; i++) {
    const q = query(staffIds[i % staffIds.length], 1 + (i % 12));
    const url = new URL(`/public/${PERF_SLUG}/availability`, args['base-url']);
    url.search = new URLSearchParams({
      serviceId,
      staffId: q.staffId!,
      from: q.from.toISOString(),
      to: q.to.toISOString(),
    }).toString();
    const t0 = performance.now();
    const res = await fetch(url);
    await res.arrayBuffer();
    samples.push(performance.now() - t0);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }
  console.log(`- 1 calendar × 7 days: ${percentiles(samples)} (${RUNS} runs)`);
}

await client.end();
