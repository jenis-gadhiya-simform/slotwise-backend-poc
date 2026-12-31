import { HttpStatus } from '@nestjs/common';
import { Policy } from '@nestjs/authorization';
import { addHours, isAfter, isBefore } from 'date-fns';
import {
  BookingStatus,
  MemberRole,
  type Prisma,
} from '../../../generated/prisma/client.js';
import {
  type CustomerSubject,
  isStaffSubject,
  ROLE_RANK,
  type StaffSubject,
  type Subject,
} from '../../../shared/context/subject.js';
import { ErrorCode } from '../../../shared/errors/domain-error.js';
import { Allow, type Decision, deny, notVisible } from '../decision.js';

/** What the rules read from a booking. */
export interface BookingFacts {
  staffId: string;
  status: BookingStatus;
  startAt: Date;
  endAt: Date;
  holdExpiresAt: Date | null;
  customerAccountId: string | null;
}

/** The business's settings the rules depend on (environment attributes). */
export interface BookingRules {
  /** A4: customers change bookings until this many hours before the start. */
  cancellationWindowHours: number;
  /** A5: Staff/Receptionists can't change bookings that ended longer ago. */
  staffEditPastHours: number;
}

const NOT_FOUND = 'Booking not found';

/**
 * The status a booking really has at `now`: a HELD booking whose hold ran
 * out is EXPIRED even before the sweep job rewrites the row.
 */
export function effectiveStatus(
  booking: Pick<BookingFacts, 'status' | 'holdExpiresAt'>,
  now: Date,
): BookingStatus {
  if (
    booking.status === BookingStatus.HELD &&
    (!booking.holdExpiresAt || !isAfter(booking.holdExpiresAt, now))
  ) {
    return BookingStatus.EXPIRED;
  }
  return booking.status;
}

/** HELD (unexpired) or CONFIRMED: the only bookings that can still change (A3). */
export function isModifiable(
  booking: Pick<BookingFacts, 'status' | 'holdExpiresAt'>,
  now: Date,
): boolean {
  const status = effectiveStatus(booking, now);
  return status === BookingStatus.HELD || status === BookingStatus.CONFIRMED;
}

/**
 * Bookings (F03 rules A1–A5, F07). Pure: every rule takes `now`.
 *
 * - A1 own calendar: Staff see and act only on bookings of their own
 *   calendar (another's is a 404); Owner, Manager and Receptionist on any.
 * - A2 own booking: a customer only on bookings of their account (404).
 * - A3 status: only HELD (unexpired) or CONFIRMED bookings change (409).
 * - A4 customer window: customers cancel or reschedule only until
 *   `cancellationWindowHours` before the start (403).
 * - A5 past lock: Staff and Receptionists can't change a booking that ended
 *   more than `staffEditPastHours` ago; Owner and Manager can (403).
 */
@Policy()
export class BookingPolicy {
  // --- route abilities (the coarse gate) --------------------------------------

  /** Staff-side booking routes: any member; the booking decides. */
  access(subject: Subject | null): boolean {
    return isStaffSubject(subject);
  }

  /** Confirming a HELD booking without its deposit: Receptionist and up. */
  waive(subject: Subject | null): boolean {
    return (
      isStaffSubject(subject) &&
      ROLE_RANK[subject.role] >= ROLE_RANK[MemberRole.RECEPTIONIST]
    );
  }

  // --- lists ------------------------------------------------------------------

  /** A1 as a Prisma `where`: Staff list only their own calendar. */
  scope(subject: StaffSubject): Prisma.BookingWhereInput {
    if (subject.role === MemberRole.STAFF) {
      return { staffId: { in: subject.staffId ? [subject.staffId] : [] } };
    }
    return {};
  }

  // --- staff side -------------------------------------------------------------

  read(
    subject: StaffSubject,
    booking: Pick<BookingFacts, 'staffId'>,
  ): Decision {
    if (
      subject.role === MemberRole.STAFF &&
      booking.staffId !== subject.staffId
    ) {
      return notVisible(NOT_FOUND);
    }
    return Allow;
  }

  /** Booking onto (or moving a booking to) `staffId`'s calendar. */
  bookOnto(subject: StaffSubject, staffId: string): Decision {
    if (subject.role === MemberRole.STAFF && staffId !== subject.staffId) {
      return deny(
        HttpStatus.FORBIDDEN,
        ErrorCode.Forbidden,
        'Staff can only book their own calendar',
      );
    }
    return Allow;
  }

  /** `waiveDeposit: true` on a staff-side create: same roles as the route ability `waive`. */
  createWithoutDeposit(subject: StaffSubject): Decision {
    return this.waive(subject)
      ? Allow
      : deny(
          HttpStatus.FORBIDDEN,
          ErrorCode.Forbidden,
          'Only an Owner, Manager or Receptionist can waive a deposit',
        );
  }

  /** Reschedule or cancel (A1, A3, A5). */
  change(
    subject: StaffSubject,
    booking: BookingFacts,
    rules: BookingRules,
    now: Date,
  ): Decision {
    const visible = this.read(subject, booking);
    if (!visible.allowed) return visible;
    if (!isModifiable(booking, now)) return notModifiable(booking, now);
    return this.pastLock(subject, booking, rules, now);
  }

  /** Mark as done: Owner/Manager on any, Staff and Receptionists on their own calendar. */
  complete(
    subject: StaffSubject,
    booking: BookingFacts,
    rules: BookingRules,
    now: Date,
  ): Decision {
    const visible = this.read(subject, booking);
    if (!visible.allowed) return visible;
    if (
      ROLE_RANK[subject.role] < ROLE_RANK[MemberRole.MANAGER] &&
      booking.staffId !== subject.staffId
    ) {
      return deny(
        HttpStatus.FORBIDDEN,
        ErrorCode.Forbidden,
        "Only an Owner or Manager can complete another member's booking",
      );
    }
    if (effectiveStatus(booking, now) !== BookingStatus.CONFIRMED) {
      return deny(
        HttpStatus.CONFLICT,
        ErrorCode.BookingNotModifiable,
        `Only a confirmed booking can be completed (this one is ${effectiveStatus(booking, now)})`,
      );
    }
    if (isAfter(booking.startAt, now)) {
      return deny(
        HttpStatus.CONFLICT,
        ErrorCode.BookingNotStarted,
        'The booking has not started yet',
      );
    }
    return this.pastLock(subject, booking, rules, now);
  }

  /** Confirm a HELD booking without its deposit (route ability: `waive`). */
  waiveDeposit(
    subject: StaffSubject,
    booking: BookingFacts,
    now: Date,
  ): Decision {
    const visible = this.read(subject, booking);
    if (!visible.allowed) return visible;
    if (booking.status === BookingStatus.HELD && !isModifiable(booking, now)) {
      return deny(
        HttpStatus.CONFLICT,
        ErrorCode.HoldExpired,
        'The hold has expired: book the time again',
      );
    }
    if (booking.status !== BookingStatus.HELD) {
      return deny(
        HttpStatus.CONFLICT,
        ErrorCode.BookingNotModifiable,
        `Only a booking waiting for its deposit can be confirmed without it (this one is ${booking.status})`,
      );
    }
    return Allow;
  }

  // --- customer side ----------------------------------------------------------

  customerRead(
    subject: CustomerSubject,
    booking: Pick<BookingFacts, 'customerAccountId'>,
  ): Decision {
    return booking.customerAccountId === subject.accountId
      ? Allow
      : notVisible(NOT_FOUND);
  }

  customerCancel(
    subject: CustomerSubject,
    booking: BookingFacts,
    rules: BookingRules,
    now: Date,
  ): Decision {
    const visible = this.customerRead(subject, booking);
    if (!visible.allowed) return visible;
    if (!isModifiable(booking, now)) return notModifiable(booking, now);
    return this.customerWindow(booking, rules, now);
  }

  /** Customers move only confirmed bookings (a HELD one is paid or left to expire). */
  customerReschedule(
    subject: CustomerSubject,
    booking: BookingFacts,
    rules: BookingRules,
    now: Date,
  ): Decision {
    const visible = this.customerRead(subject, booking);
    if (!visible.allowed) return visible;
    if (effectiveStatus(booking, now) !== BookingStatus.CONFIRMED) {
      return deny(
        HttpStatus.CONFLICT,
        ErrorCode.BookingNotModifiable,
        `Only a confirmed booking can be rescheduled (this one is ${effectiveStatus(booking, now)})`,
      );
    }
    return this.customerWindow(booking, rules, now);
  }

  // --- shared rules -----------------------------------------------------------

  /** A4: at least `cancellationWindowHours` before the start. */
  private customerWindow(
    booking: Pick<BookingFacts, 'startAt'>,
    rules: BookingRules,
    now: Date,
  ): Decision {
    const deadline = addHours(booking.startAt, -rules.cancellationWindowHours);
    if (isAfter(now, deadline)) {
      return deny(
        HttpStatus.FORBIDDEN,
        ErrorCode.CancellationWindowPassed,
        `Bookings can only be changed online until ${rules.cancellationWindowHours} h before the start: please call the business`,
      );
    }
    return Allow;
  }

  /** A5: below Manager, nothing that ended more than `staffEditPastHours` ago. */
  private pastLock(
    subject: StaffSubject,
    booking: Pick<BookingFacts, 'endAt'>,
    rules: BookingRules,
    now: Date,
  ): Decision {
    if (ROLE_RANK[subject.role] >= ROLE_RANK[MemberRole.MANAGER]) return Allow;
    const lockedFrom = addHours(booking.endAt, rules.staffEditPastHours);
    if (isBefore(lockedFrom, now)) {
      return deny(
        HttpStatus.FORBIDDEN,
        ErrorCode.PastBookingLocked,
        `Bookings that ended more than ${rules.staffEditPastHours} h ago can only be changed by an Owner or Manager`,
      );
    }
    return Allow;
  }
}

function notModifiable(
  booking: Pick<BookingFacts, 'status' | 'holdExpiresAt'>,
  now: Date,
): Decision {
  return deny(
    HttpStatus.CONFLICT,
    ErrorCode.BookingNotModifiable,
    `This booking can no longer be changed (it is ${effectiveStatus(booking, now)})`,
  );
}
