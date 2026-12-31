import { addHours, addMinutes } from 'date-fns';
import {
  BookingStatus,
  type MemberRole,
} from '../../../generated/prisma/client.js';
import type {
  CustomerSubject,
  StaffSubject,
} from '../../../shared/context/subject.js';
import {
  type BookingFacts,
  BookingPolicy,
  effectiveStatus,
} from './booking.policy.js';

const as = (role: MemberRole, staffId: string | null): StaffSubject => ({
  kind: 'staff',
  userId: `u-${staffId}`,
  tenantId: 't1',
  role,
  staffId,
});
const customer = (accountId: string): CustomerSubject => ({
  kind: 'customer',
  accountId,
});

const NOW = new Date('2026-12-10T06:00:00.000Z');
const rules = { cancellationWindowHours: 24, staffEditPastHours: 24 };

/** Maya's confirmed booking for customer account c-priya, two days ahead. */
const booking = (overrides: Partial<BookingFacts> = {}): BookingFacts => ({
  staffId: 's-maya',
  status: BookingStatus.CONFIRMED,
  startAt: addHours(NOW, 48),
  endAt: addHours(NOW, 49),
  holdExpiresAt: null,
  customerAccountId: 'c-priya',
  ...overrides,
});

const denied = (status: number, code: string) => ({
  allowed: false,
  status,
  code,
});

describe('BookingPolicy', () => {
  const policy = new BookingPolicy();

  describe('route abilities', () => {
    it('any member reaches the staff routes; customers and anonymous do not', () => {
      expect(policy.access(as('STAFF', 's-maya'))).toBe(true);
      expect(policy.access(customer('c'))).toBe(false);
      expect(policy.access(null)).toBe(false);
    });

    it('waiving a deposit is for Receptionist and up', () => {
      expect(policy.waive(as('RECEPTIONIST', null))).toBe(true);
      expect(policy.waive(as('OWNER', null))).toBe(true);
      expect(policy.waive(as('STAFF', 's-maya'))).toBe(false);
      expect(policy.waive(customer('c'))).toBe(false);
      expect(policy.createWithoutDeposit(as('STAFF', 's-maya'))).toMatchObject(
        denied(403, 'FORBIDDEN'),
      );
    });
  });

  describe('A1 own calendar', () => {
    it('two Staff, same role: own booking allowed, the other’s is a 404', () => {
      expect(policy.read(as('STAFF', 's-maya'), booking()).allowed).toBe(true);
      expect(policy.read(as('STAFF', 's-ravi'), booking())).toMatchObject(
        denied(404, 'NOT_FOUND'),
      );
      expect(
        policy.change(as('STAFF', 's-ravi'), booking(), rules, NOW),
      ).toMatchObject(denied(404, 'NOT_FOUND'));
    });

    it('Owner, Manager and Receptionist read and change any calendar', () => {
      for (const role of ['OWNER', 'MANAGER', 'RECEPTIONIST'] as const) {
        expect(policy.read(as(role, null), booking()).allowed).toBe(true);
        expect(
          policy.change(as(role, null), booking(), rules, NOW).allowed,
        ).toBe(true);
      }
    });

    it('lists: Staff are scoped to their calendar, others see all', () => {
      expect(policy.scope(as('STAFF', 's-maya'))).toEqual({
        staffId: { in: ['s-maya'] },
      });
      expect(policy.scope(as('STAFF', null))).toEqual({
        staffId: { in: [] },
      });
      expect(policy.scope(as('RECEPTIONIST', 's-desk'))).toEqual({});
    });

    it('Staff book only their own calendar', () => {
      expect(policy.bookOnto(as('STAFF', 's-maya'), 's-maya').allowed).toBe(
        true,
      );
      expect(policy.bookOnto(as('STAFF', 's-maya'), 's-ravi')).toMatchObject(
        denied(403, 'FORBIDDEN'),
      );
      expect(
        policy.bookOnto(as('RECEPTIONIST', 's-desk'), 's-ravi').allowed,
      ).toBe(true);
    });
  });

  describe('A2 own booking (customer)', () => {
    it('only the account that booked sees it; others get a 404', () => {
      expect(policy.customerRead(customer('c-priya'), booking()).allowed).toBe(
        true,
      );
      expect(policy.customerRead(customer('c-other'), booking())).toMatchObject(
        denied(404, 'NOT_FOUND'),
      );
      expect(
        policy.customerCancel(customer('c-other'), booking(), rules, NOW),
      ).toMatchObject(denied(404, 'NOT_FOUND'));
      // A walk-in has no account: no customer sees it.
      expect(
        policy.customerRead(
          customer('c-priya'),
          booking({ customerAccountId: null }),
        ).allowed,
      ).toBe(false);
    });
  });

  describe('A3 status', () => {
    it('HELD (live) and CONFIRMED change; everything else is 409', () => {
      const owner = as('OWNER', null);
      const live = booking({
        status: BookingStatus.HELD,
        holdExpiresAt: addMinutes(NOW, 5),
      });
      expect(policy.change(owner, live, rules, NOW).allowed).toBe(true);
      for (const status of [
        BookingStatus.CANCELLED,
        BookingStatus.EXPIRED,
        BookingStatus.COMPLETED,
        BookingStatus.NO_SHOW,
      ]) {
        expect(
          policy.change(owner, booking({ status }), rules, NOW),
        ).toMatchObject(denied(409, 'BOOKING_NOT_MODIFIABLE'));
      }
    });

    it('a HELD booking whose hold ran out is EXPIRED, swept or not', () => {
      const lapsed = booking({
        status: BookingStatus.HELD,
        holdExpiresAt: NOW,
      });
      expect(effectiveStatus(lapsed, NOW)).toBe(BookingStatus.EXPIRED);
      expect(
        policy.change(as('OWNER', null), lapsed, rules, NOW),
      ).toMatchObject(denied(409, 'BOOKING_NOT_MODIFIABLE'));
      expect(
        policy.customerCancel(customer('c-priya'), lapsed, rules, NOW),
      ).toMatchObject(denied(409, 'BOOKING_NOT_MODIFIABLE'));
    });

    it('customers reschedule only confirmed bookings', () => {
      const held = booking({
        status: BookingStatus.HELD,
        holdExpiresAt: addMinutes(NOW, 5),
      });
      expect(
        policy.customerReschedule(customer('c-priya'), held, rules, NOW),
      ).toMatchObject(denied(409, 'BOOKING_NOT_MODIFIABLE'));
      expect(
        policy.customerCancel(customer('c-priya'), held, rules, NOW).allowed,
      ).toBe(true);
    });
  });

  describe('A4 customer window', () => {
    const me = customer('c-priya');

    it('allowed until exactly cancellationWindowHours before the start', () => {
      const atEdge = booking({ startAt: addHours(NOW, 24) });
      expect(policy.customerCancel(me, atEdge, rules, NOW).allowed).toBe(true);
      expect(policy.customerReschedule(me, atEdge, rules, NOW).allowed).toBe(
        true,
      );
    });

    it('403 CANCELLATION_WINDOW_PASSED inside the window', () => {
      const soon = booking({ startAt: addHours(NOW, 23) });
      for (const decision of [
        policy.customerCancel(me, soon, rules, NOW),
        policy.customerReschedule(me, soon, rules, NOW),
      ]) {
        expect(decision).toMatchObject(
          denied(403, 'CANCELLATION_WINDOW_PASSED'),
        );
      }
    });

    it('a window of 0 allows changes up to the start', () => {
      const soon = booking({ startAt: addMinutes(NOW, 1) });
      expect(
        policy.customerCancel(
          me,
          soon,
          { ...rules, cancellationWindowHours: 0 },
          NOW,
        ).allowed,
      ).toBe(true);
    });

    it('does not apply to members', () => {
      const soon = booking({ startAt: addMinutes(NOW, 30) });
      expect(
        policy.change(as('STAFF', 's-maya'), soon, rules, NOW).allowed,
      ).toBe(true);
    });
  });

  describe('A5 past lock', () => {
    const ended = (hoursAgo: number) =>
      booking({
        startAt: addHours(NOW, -hoursAgo - 1),
        endAt: addHours(NOW, -hoursAgo),
      });

    it('Staff and Receptionists change a booking up to staffEditPastHours after it ended', () => {
      for (const role of ['STAFF', 'RECEPTIONIST'] as const) {
        expect(
          policy.change(as(role, 's-maya'), ended(24), rules, NOW).allowed,
        ).toBe(true);
        expect(
          policy.change(as(role, 's-maya'), ended(25), rules, NOW),
        ).toMatchObject(denied(403, 'PAST_BOOKING_LOCKED'));
      }
    });

    it('Owner and Manager can', () => {
      for (const role of ['OWNER', 'MANAGER'] as const) {
        expect(
          policy.change(as(role, null), ended(500), rules, NOW).allowed,
        ).toBe(true);
      }
    });
  });

  describe('complete', () => {
    const started = booking({
      startAt: addMinutes(NOW, -10),
      endAt: addMinutes(NOW, 50),
    });

    it('Owner/Manager on any calendar, Staff and Receptionists on their own', () => {
      expect(
        policy.complete(as('MANAGER', null), started, rules, NOW).allowed,
      ).toBe(true);
      expect(
        policy.complete(as('STAFF', 's-maya'), started, rules, NOW).allowed,
      ).toBe(true);
      expect(
        policy.complete(as('RECEPTIONIST', 's-desk'), started, rules, NOW),
      ).toMatchObject(denied(403, 'FORBIDDEN'));
      expect(
        policy.complete(as('STAFF', 's-ravi'), started, rules, NOW),
      ).toMatchObject(denied(404, 'NOT_FOUND'));
    });

    it('only CONFIRMED bookings that have started', () => {
      const owner = as('OWNER', null);
      expect(policy.complete(owner, booking(), rules, NOW)).toMatchObject(
        denied(409, 'BOOKING_NOT_STARTED'),
      );
      expect(
        policy.complete(
          owner,
          { ...started, status: BookingStatus.CANCELLED },
          rules,
          NOW,
        ),
      ).toMatchObject(denied(409, 'BOOKING_NOT_MODIFIABLE'));
    });
  });

  describe('waiveDeposit', () => {
    const desk = as('RECEPTIONIST', 's-desk');

    it('a live hold can be confirmed without the deposit', () => {
      const held = booking({
        status: BookingStatus.HELD,
        holdExpiresAt: addMinutes(NOW, 5),
      });
      expect(policy.waiveDeposit(desk, held, NOW).allowed).toBe(true);
    });

    it('409 HOLD_EXPIRED for a lapsed hold, BOOKING_NOT_MODIFIABLE otherwise', () => {
      expect(
        policy.waiveDeposit(
          desk,
          booking({ status: BookingStatus.HELD, holdExpiresAt: NOW }),
          NOW,
        ),
      ).toMatchObject(denied(409, 'HOLD_EXPIRED'));
      expect(policy.waiveDeposit(desk, booking(), NOW)).toMatchObject(
        denied(409, 'BOOKING_NOT_MODIFIABLE'),
      );
    });
  });
});
