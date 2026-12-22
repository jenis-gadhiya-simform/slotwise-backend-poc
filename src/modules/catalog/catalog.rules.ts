import { HttpStatus } from '@nestjs/common';
import { UTCDate } from '@date-fns/utc';
import { addDays, isAfter, isBefore } from 'date-fns';
import type { Prisma } from '../../generated/prisma/client.js';
import { DomainError, ErrorCode } from '../../shared/errors/domain-error.js';

/**
 * A time-off or holiday range must end after it starts and last at most
 * `maxDays` UTC days (so never off by a DST hour): 422 `INVALID_TIME_RANGE`. Checked in the service (not the
 * schema) so that a PATCH is checked against the merged record.
 */
export function assertTimeRange(
  range: { startsAt: Date; endsAt: Date },
  maxDays: number,
): void {
  if (!isBefore(range.startsAt, range.endsAt)) {
    throw new DomainError(
      HttpStatus.UNPROCESSABLE_ENTITY,
      ErrorCode.InvalidTimeRange,
      'endsAt must be after startsAt',
    );
  }
  if (isAfter(range.endsAt, addDays(new UTCDate(range.startsAt), maxDays))) {
    throw new DomainError(
      HttpStatus.UNPROCESSABLE_ENTITY,
      ErrorCode.InvalidTimeRange,
      `A range can last at most ${maxDays} days`,
    );
  }
}

/** `0 ≤ depositMinor ≤ priceMinor`, else 422 `DEPOSIT_EXCEEDS_PRICE`. */
export function assertDepositWithinPrice(service: {
  priceMinor: number;
  depositMinor: number;
}): void {
  if (service.depositMinor > service.priceMinor) {
    throw new DomainError(
      HttpStatus.UNPROCESSABLE_ENTITY,
      ErrorCode.DepositExceedsPrice,
      'depositMinor cannot be more than priceMinor',
    );
  }
}

type AuditValue = string | number | boolean | null;

function toAuditValue(value: unknown): AuditValue {
  if (value instanceof Date) return value.toISOString();
  if (value === undefined) return null;
  return value as AuditValue;
}

/**
 * The fields of `keys` that differ between `before` and `after`, as audit
 * JSON (dates as ISO strings). Empty objects when nothing changed.
 */
export function auditChanges<T extends object>(
  before: T,
  after: T,
  keys: readonly (keyof T & string)[],
): { before: Prisma.InputJsonObject; after: Prisma.InputJsonObject } {
  const changed = keys.filter(
    (key) => toAuditValue(before[key]) !== toAuditValue(after[key]),
  );
  return {
    before: Object.fromEntries(
      changed.map((key) => [key, toAuditValue(before[key])]),
    ),
    after: Object.fromEntries(
      changed.map((key) => [key, toAuditValue(after[key])]),
    ),
  };
}

/** A whole record as audit JSON (dates as ISO strings). */
export function auditSnapshot<T extends object>(
  record: T,
  keys: readonly (keyof T & string)[],
): Prisma.InputJsonObject {
  return Object.fromEntries(
    keys.map((key) => [key, toAuditValue(record[key])]),
  );
}
