import { Injectable } from '@nestjs/common';
import { InjectRedis } from '@nestjs-redis/client';
import {
  type IdempotencyAcquireResult,
  IdempotencyStorage,
  type IdempotencyStore,
  type IdempotencyStoredPayload,
} from '@nestjs/idempotency';
import type { RedisClientType } from 'redis';

/** Prefix of every idempotency record in Redis. */
export const IDEMPOTENCY_KEY_PREFIX = 'idem:';

const LockState = { IN_FLIGHT: 'in-flight', COMPLETED: 'completed' } as const;

/**
 * One hash per key: `state`, `fingerprint`, and `owner` (a lock) or
 * `response` (a completed record). Redis expires the hash, so an expired lock
 * or record simply doesn't exist. Every method is one Lua script, so the
 * check and the write are atomic across instances.
 */
const ACQUIRE = `
local v = redis.call('HMGET', KEYS[1], 'state', 'fingerprint', 'response')
if v[1] == '${LockState.COMPLETED}' then return { v[1], v[2], v[3] } end
if v[1] == '${LockState.IN_FLIGHT}' then return { v[1], v[2] } end
redis.call('DEL', KEYS[1])
redis.call('HSET', KEYS[1], 'state', '${LockState.IN_FLIGHT}', 'fingerprint', ARGV[1], 'owner', ARGV[2])
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return { 'acquired' }
`;

/** Shared prefix of the three compare-and-set scripts: `owner` holds a live lock. */
const OWNS_LOCK = `
local v = redis.call('HMGET', KEYS[1], 'state', 'owner')
if v[1] ~= '${LockState.IN_FLIGHT}' or v[2] ~= ARGV[1] then return 0 end
`;

const COMPLETE = `${OWNS_LOCK}
redis.call('HDEL', KEYS[1], 'owner')
redis.call('HSET', KEYS[1], 'state', '${LockState.COMPLETED}', 'response', ARGV[2])
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return 1
`;

const RELEASE = `${OWNS_LOCK}
redis.call('DEL', KEYS[1])
return 1
`;

const EXTEND = `${OWNS_LOCK}
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return 1
`;

/**
 * `@nestjs/idempotency` records in the shared Redis (F07), so a retry that
 * lands on another instance still gets the stored response. Registers
 * itself as the package's store when Nest creates it.
 */
@Injectable()
export class RedisIdempotencyStore implements IdempotencyStore {
  constructor(
    @InjectRedis() private readonly redis: RedisClientType,
    storage: IdempotencyStorage,
  ) {
    storage.registerSource(this);
  }

  async acquire(
    key: string,
    owner: string,
    fingerprint: string,
    lockTtl: number,
  ): Promise<IdempotencyAcquireResult> {
    const [state, storedFingerprint, response] = (await this.redis.eval(
      ACQUIRE,
      {
        keys: [this.redisKey(key)],
        arguments: [fingerprint, owner, String(lockTtl)],
      },
    )) as [string, string?, string?];
    if (state === LockState.COMPLETED) {
      return {
        state,
        fingerprint: storedFingerprint ?? '',
        response: JSON.parse(response ?? 'null') as IdempotencyStoredPayload,
      };
    }
    if (state === LockState.IN_FLIGHT) {
      return { state, fingerprint: storedFingerprint ?? '' };
    }
    return { state: 'acquired' };
  }

  async complete(
    key: string,
    owner: string,
    response: IdempotencyStoredPayload,
    ttl: number,
  ): Promise<boolean> {
    return this.compareAndSet(COMPLETE, key, [
      owner,
      JSON.stringify(response),
      String(ttl),
    ]);
  }

  release(key: string, owner: string): Promise<boolean> {
    return this.compareAndSet(RELEASE, key, [owner]);
  }

  extend(key: string, owner: string, lockTtl: number): Promise<boolean> {
    return this.compareAndSet(EXTEND, key, [owner, String(lockTtl)]);
  }

  private async compareAndSet(
    script: string,
    key: string,
    args: string[],
  ): Promise<boolean> {
    const done = await this.redis.eval(script, {
      keys: [this.redisKey(key)],
      arguments: args,
    });
    return done === 1;
  }

  private redisKey(key: string): string {
    return `${IDEMPOTENCY_KEY_PREFIX}${key}`;
  }
}
