import { effectiveStatus } from '../authorization/policies/booking.policy.js';
import type {
  BookingRow,
  OwnBookingRow,
} from './repositories/bookings.repository.js';

/**
 * A booking as members see it. `status` is the effective one (a lapsed hold
 * reads EXPIRED before the sweep rewrites it); `endAt` includes the
 * service's buffer, `service.durationMin` is the appointment itself.
 */
export function staffBookingView(row: BookingRow, now: Date) {
  return {
    id: row.id,
    status: effectiveStatus(row, now),
    startAt: row.startAt,
    endAt: row.endAt,
    holdExpiresAt: row.holdExpiresAt,
    priceMinor: row.priceMinor,
    depositMinor: row.depositMinor,
    depositWaived: row.depositWaived,
    source: row.source,
    notes: row.notes,
    version: row.version,
    cancelledAt: row.cancelledAt,
    cancelReason: row.cancelReason,
    createdAt: row.createdAt,
    staff: row.staff,
    service: row.service,
    // A9 (contact fields): Staff only reach bookings of their own calendar
    // (A1), so every member who sees the booking may see these. F08 adds
    // field-level rules when customers become searchable.
    customer: {
      id: row.customer.id,
      name: row.customer.name,
      email: row.customer.email,
      phone: row.customer.phoneE164,
    },
  };
}
export type StaffBookingView = ReturnType<typeof staffBookingView>;

/** Names a customer's booking needs, resolved per business. */
export interface OwnBookingNames {
  business: { slug: string; name: string };
  staff: { id: string; displayName: string } | null;
  service: { id: string; name: string; durationMin: number } | null;
}

/** A booking as its customer sees it (`/me/bookings`, the public create). */
export function customerBookingView(
  row: OwnBookingRow,
  names: OwnBookingNames,
  now: Date,
) {
  return {
    id: row.id,
    status: effectiveStatus(row, now),
    startAt: row.startAt,
    endAt: row.endAt,
    holdExpiresAt: row.holdExpiresAt,
    priceMinor: row.priceMinor,
    depositMinor: row.depositMinor,
    notes: row.notes,
    version: row.version,
    cancelledAt: row.cancelledAt,
    createdAt: row.createdAt,
    business: names.business,
    staff: names.staff,
    service: names.service,
  };
}
export type CustomerBookingView = ReturnType<typeof customerBookingView>;
