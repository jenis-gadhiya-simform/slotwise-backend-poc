import { Global, Module } from '@nestjs/common';
import { IdempotencyModule } from '@nestjs/idempotency';
import type { Request } from 'express';
import type { Principal } from '../../modules/auth/auth.types.js';
import { RedisIdempotencyStore } from './redis-idempotency.store.js';

/** How long a completed response is replayed for the same key. */
export const IDEMPOTENCY_TTL = '24h';

/**
 * `Idempotency-Key` support (F07): mark a handler `@Idempotent({ required:
 * true })` and a retried request with the same key gets the first response
 * back (`Idempotent-Replayed: true`) instead of running again. Keys are
 * per signed-in account, and records live in Redis (`RedisIdempotencyStore`).
 */
@Global()
@Module({
  imports: [
    IdempotencyModule.forRoot({
      isGlobal: true,
      ttl: IDEMPOTENCY_TTL,
      // Staff and customer ids come from different tables: keep them apart.
      scope: {
        http: (req: Request & { user?: Principal }) => {
          const user = req.user;
          return user ? `${user.kind}-${user.id}` : undefined;
        },
      },
    }),
  ],
  providers: [RedisIdempotencyStore],
})
export class SharedIdempotencyModule {}
