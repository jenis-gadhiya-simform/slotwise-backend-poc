/** A bookable start (F06): `[startsAt, startsAt + duration)` on `staffId`'s calendar. */
export interface Slot {
  startsAt: Date;
  staffId: string;
}

/** Everything the availability query needs, resolved by the service. */
export interface AvailabilityQuery {
  tenantId: string;
  serviceId: string;
  /** Null = every active calendar that offers the service. */
  staffId: string | null;
  /** The service's length; a slot needs `durationMin + bufferAfterMin` free. */
  durationMin: number;
  bufferAfterMin: number;
  from: Date;
  to: Date;
  now: Date;
  slotStepMin: number;
  minNoticeMin: number;
  maxHorizonDays: number;
  /** A booking whose own time doesn't count as busy: the one being rescheduled (F07). */
  ignoreBookingId?: string;
}

/** Longest search window: 31 days. */
export const MAX_AVAILABILITY_RANGE_DAYS = 31;
