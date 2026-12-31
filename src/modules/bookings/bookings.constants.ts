/** How long a HELD booking waits for its deposit before it stops occupying time. */
export const HOLD_MINUTES = 10;

/** Longest `GET /bookings` range: 31 days. */
export const MAX_BOOKING_RANGE_DAYS = 31;

/**
 * Members booking by phone or at the desk aren't held to the public page's
 * slot grid, notice or horizon: any whole minute inside working hours, from
 * now to a year ahead.
 */
export const STAFF_BOOKING_RULES = {
  slotStepMin: 1,
  minNoticeMin: 0,
  maxHorizonDays: 365,
} as const;

/** `audit_log.action` values for bookings (`entityType: 'booking'`). */
export const BookingAuditAction = {
  CREATED: 'booking.created',
  RESCHEDULED: 'booking.rescheduled',
  CANCELLED: 'booking.cancelled',
  COMPLETED: 'booking.completed',
  DEPOSIT_WAIVED: 'booking.deposit_waived',
} as const;

export const BOOKING_ENTITY = 'booking';
