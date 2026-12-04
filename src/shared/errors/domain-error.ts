import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Stable, machine-readable error codes clients can branch on. Codes are part
 * of the API contract: add new ones, never rename or reuse one.
 */
export const ErrorCode = {
  // Generic, derived from the HTTP status when nothing more specific applies.
  ValidationFailed: 'VALIDATION_FAILED',
  BadRequest: 'BAD_REQUEST',
  Unauthenticated: 'UNAUTHENTICATED',
  Forbidden: 'FORBIDDEN',
  NotFound: 'NOT_FOUND',
  Conflict: 'CONFLICT',
  PayloadTooLarge: 'PAYLOAD_TOO_LARGE',
  RateLimited: 'RATE_LIMITED',
  InternalError: 'INTERNAL_ERROR',
  ServiceUnavailable: 'SERVICE_UNAVAILABLE',
  // Database constraints, when a service didn't map them to a domain code.
  AlreadyExists: 'ALREADY_EXISTS',
  // Domain codes. Features add theirs here.
  /** Another booking took the time first (exclusion constraint, F07, 409). */
  SlotTaken: 'SLOT_TAKEN',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/**
 * An expected business error with a stable `code`, answered as
 * `{ "error": { "code", "message", "requestId" } }` by `ApiExceptionFilter`.
 *
 * ```ts
 * throw new DomainError(HttpStatus.CONFLICT, ErrorCode.SlotTaken, 'That slot was just booked');
 * ```
 *
 * It is an `HttpException`, so anything that understands Nest exceptions
 * (Observe, tests, Swagger) still sees the right status.
 */
export class DomainError extends HttpException {
  constructor(
    status: HttpStatus,
    readonly code: ErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, status, options);
    this.name = 'DomainError';
  }
}
