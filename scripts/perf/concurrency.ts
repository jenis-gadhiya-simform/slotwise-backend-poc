/**
 * Why bookings use an exclusion constraint (F07, docs/perf/concurrency.md).
 * Fires `--parallel` simultaneous "book staff X at 10:00" attempts, `--rounds`
 * times, against three strategies, each on its own connection per attempt:
 *
 * - naive:      SELECT overlapping rows; INSERT if none. No lock.
 * - for-update: lock the staff row (`SELECT … FOR UPDATE`), check, INSERT.
 * - exclusion:  just INSERT; `EXCLUDE USING gist` rejects overlaps (23P01).
 *
 * Prints, per strategy: successful inserts per round (1 is correct; more is
 * a double booking), how many rounds double-booked, and latency per attempt
 * and per round. Uses a scratch schema (`perf_lab`) in the database from
 * DATABASE_URL, dropped at the end; app tables are not touched.
 *
 *   npm run perf:concurrency [-- --parallel 50 --rounds 20]
 */
import { parseArgs } from 'node:util';
import pg from 'pg';

try {
  process.loadEnvFile('.env');
} catch {
  // No .env: use the real environment.
}
const { values: args } = parseArgs({
  options: {
    parallel: { type: 'string', default: '50' },
    rounds: { type: 'string', default: '20' },
  },
});
const PARALLEL = Number(args.parallel);
const ROUNDS = Number(args.rounds);

const { env } = await import('../../src/config/env.js');

const SCHEMA = 'perf_lab';
const STAFF_ID = '01937a1e-0000-7000-8000-00000000000a';
const START = '2027-01-04T04:30:00Z';
const END = '2027-01-04T05:15:00Z';

const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: PARALLEL + 2,
  options: `-c search_path=${SCHEMA},public -c TimeZone=UTC`,
});

async function setup() {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await pool.query(`CREATE SCHEMA ${SCHEMA}`);
  await pool.query(`CREATE EXTENSION IF NOT EXISTS btree_gist`);
  await pool.query(`
    CREATE TABLE ${SCHEMA}.staff (id uuid PRIMARY KEY);
    INSERT INTO ${SCHEMA}.staff VALUES ('${STAFF_ID}');
    -- naive and for-update: no constraint, the application decides.
    CREATE TABLE ${SCHEMA}.booking_plain (
      id bigserial PRIMARY KEY,
      staff_id uuid NOT NULL,
      start_at timestamptz NOT NULL,
      end_at timestamptz NOT NULL
    );
    CREATE INDEX ON ${SCHEMA}.booking_plain (staff_id, start_at);
    -- exclusion: the database decides (same constraint as booking_no_overlap).
    CREATE TABLE ${SCHEMA}.booking_excl (
      id bigserial PRIMARY KEY,
      staff_id uuid NOT NULL,
      start_at timestamptz NOT NULL,
      end_at timestamptz NOT NULL,
      EXCLUDE USING gist (staff_id WITH =, tstzrange(start_at, end_at, '[)') WITH &&)
    );
  `);
}

type Attempt = (client: pg.PoolClient) => Promise<boolean>;

/** 40P01s seen in the current strategy's run. */
let deadlocks = 0;

const overlapCheck = `
  SELECT 1 FROM booking_plain
  WHERE staff_id = $1 AND start_at < $3 AND end_at > $2 LIMIT 1`;
const insertPlain = `INSERT INTO booking_plain (staff_id, start_at, end_at) VALUES ($1, $2, $3)`;

const strategies: Record<string, { table: string; attempt: Attempt }> = {
  naive: {
    table: 'booking_plain',
    attempt: async (c) => {
      await c.query('BEGIN');
      const taken = await c.query(overlapCheck, [STAFF_ID, START, END]);
      if (taken.rowCount) {
        await c.query('ROLLBACK');
        return false;
      }
      await c.query(insertPlain, [STAFF_ID, START, END]);
      await c.query('COMMIT');
      return true;
    },
  },
  'for-update': {
    table: 'booking_plain',
    attempt: async (c) => {
      await c.query('BEGIN');
      // Every booking for this calendar now queues behind this lock.
      await c.query('SELECT 1 FROM staff WHERE id = $1 FOR UPDATE', [STAFF_ID]);
      const taken = await c.query(overlapCheck, [STAFF_ID, START, END]);
      if (taken.rowCount) {
        await c.query('ROLLBACK');
        return false;
      }
      await c.query(insertPlain, [STAFF_ID, START, END]);
      await c.query('COMMIT');
      return true;
    },
  },
  'exclusion + on conflict': {
    table: 'booking_excl',
    // Speculative insertion: on a concurrent conflicting insert it backs off
    // instead of waiting, so no deadlocks. No row back = slot taken.
    attempt: async (c) => {
      const res = await c.query(
        'INSERT INTO booking_excl (staff_id, start_at, end_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING id',
        [STAFF_ID, START, END],
      );
      return res.rowCount === 1;
    },
  },
  exclusion: {
    table: 'booking_excl',
    attempt: async (c) => {
      try {
        await c.query(
          'INSERT INTO booking_excl (staff_id, start_at, end_at) VALUES ($1, $2, $3)',
          [STAFF_ID, START, END],
        );
        return true;
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === '23P01') return false;
        // Concurrent inserts into an exclusion constraint can wait on each
        // other; Postgres aborts one (the app retries it, see BookingsService).
        if (code === '40P01') {
          deadlocks++;
          return false;
        }
        throw error;
      }
    },
  },
};

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

const fmt = (ms: number) => `${ms.toFixed(1)} ms`;

async function run(
  name: string,
  { table, attempt }: (typeof strategies)[string],
) {
  deadlocks = 0;
  const latencies: number[] = [];
  const roundTimes: number[] = [];
  const winsPerRound: number[] = [];
  for (let round = 0; round < ROUNDS; round++) {
    await pool.query(`TRUNCATE ${table}`);
    // Check out every connection first, so the attempts really start together.
    const clients = await Promise.all(
      Array.from({ length: PARALLEL }, () => pool.connect()),
    );
    const roundStart = performance.now();
    const results = await Promise.all(
      clients.map(async (client) => {
        const t0 = performance.now();
        try {
          return await attempt(client);
        } finally {
          latencies.push(performance.now() - t0);
          client.release();
        }
      }),
    );
    roundTimes.push(performance.now() - roundStart);
    winsPerRound.push(results.filter(Boolean).length);
  }
  latencies.sort((a, b) => a - b);
  roundTimes.sort((a, b) => a - b);
  const doubleBooked = winsPerRound.filter((w) => w > 1).length;
  return {
    strategy: name,
    'inserts/round': `${Math.min(...winsPerRound)}–${Math.max(...winsPerRound)}`,
    'double-booked rounds': `${doubleBooked}/${ROUNDS}`,
    deadlocks,
    'attempt p50': fmt(percentile(latencies, 0.5)),
    'attempt p95': fmt(percentile(latencies, 0.95)),
    'round p50': fmt(percentile(roundTimes, 0.5)),
  };
}

try {
  await setup();
  console.log(
    `${PARALLEL} parallel attempts for one slot × ${ROUNDS} rounds per strategy\n`,
  );
  const rows = [];
  for (const [name, strategy] of Object.entries(strategies)) {
    rows.push(await run(name, strategy));
  }
  console.table(rows);
} finally {
  await pool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`).catch(() => {});
  await pool.end();
}
