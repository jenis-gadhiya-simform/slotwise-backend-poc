import { IdempotencyStorage } from '@nestjs/idempotency';
import { idempotencyStoreContract } from '@nestjs/idempotency/testing';
import { createClient, type RedisClientType } from 'redis';
import { RedisIdempotencyStore } from '../src/shared/idempotency/redis-idempotency.store.js';

// Requires `docker compose up -d`. The package's store contract, run against
// real Redis (the e2e logical database).
describe('RedisIdempotencyStore (contract)', () => {
  let redis: RedisClientType;

  beforeAll(async () => {
    redis = createClient({ url: process.env.REDIS_URL });
    await redis.connect();
  });

  afterAll(async () => {
    await redis.flushDb();
    await redis.close();
  });

  const cases = idempotencyStoreContract(
    () => new RedisIdempotencyStore(redis, new IdempotencyStorage()),
    { concurrent: { callers: 20 } },
  );
  for (const contractCase of cases) {
    it(contractCase.name, () => contractCase.run());
  }
});
