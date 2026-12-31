import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { UTCDate } from '@date-fns/utc';
import {
  addDays,
  addMilliseconds,
  addMinutes,
  differenceInMinutes,
  isAfter,
  isBefore,
  isEqual,
} from 'date-fns';
import {
  BookingSource,
  BookingStatus,
  TenantStatus,
} from '../../generated/prisma/client.js';
import type { CustomerSubject } from '../../shared/context/subject.js';
import {
  isExclusionViolation,
  isRetryableConflict,
} from '../../shared/database/prisma-errors.js';
import {
  type TenantTx,
  TenantPrismaService,
} from '../../shared/database/tenant-prisma.service.js';
import { DomainError, ErrorCode } from '../../shared/errors/domain-error.js';
import { AuditService } from '../audit/audit.service.js';
import type { CustomerPrincipal } from '../auth/auth.types.js';
import { requireStaffSubject } from '../authorization/current-subject.js';
import { enforce } from '../authorization/decision.js';
import {
  BookingPolicy,
  type BookingRules,
} from '../authorization/policies/booking.policy.js';
import { AvailabilityRepository } from '../availability/repositories/availability.repository.js';
import type { TenantView } from '../tenancy/repositories/tenants.repository.js';
import { TenantsRepository } from '../tenancy/repositories/tenants.repository.js';
import {
  BOOKING_ENTITY,
  BookingAuditAction,
  HOLD_MINUTES,
  MAX_BOOKING_RANGE_DAYS,
  STAFF_BOOKING_RULES,
} from './bookings.constants.js';
import type {
  CancelBookingDto,
  ListBookingsQuery,
  PublicCreateBookingDto,
  RescheduleBookingDto,
  StaffCreateBookingDto,
} from './bookings.schemas.js';
import {
  type BookingRow,
  BookingsRepository,
} from './repositories/bookings.repository.js';
import {
  type CustomerRow,
  CustomersRepository,
} from './repositories/customers.repository.js';

/** Statuses a booking can be changed from (A3). */
const CHANGEABLE = [BookingStatus.HELD, BookingStatus.CONFIRMED];

/** The slot grid, notice and horizon a start time is checked against. */
type SlotRules = Pick<
  TenantView,
  'slotStepMin' | 'minNoticeMin' | 'maxHorizonDays'
>;

interface NewBooking {
  tenant: TenantView;
  service: { id: string; durationMin: number; bufferAfterMin: number };
  staffId: string | null;
  startAt: Date;
  slotRules: SlotRules;
  customer: CustomerRow;
  priceMinor: number;
  depositMinor: number;
  waiveDeposit: boolean;
  source: BookingSource;
  notes?: string;
}

/**
 * Creating and changing bookings (F07) with no double bookings. The
 * guarantee is the database's: `booking_no_overlap` rejects a second
 * HELD/CONFIRMED booking that overlaps on one calendar (23P01 → 409
 * `SLOT_TAKEN`), however many requests race. The availability check before
 * it only gives a clear error (`SLOT_UNAVAILABLE`) for times that were never
 * free; holds that ran out are marked EXPIRED in the same transaction, since
 * the constraint can't read the clock.
 */
@Injectable()
export class BookingsService {
  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    private readonly tenants: TenantsRepository,
    private readonly bookings: BookingsRepository,
    private readonly customers: CustomersRepository,
    private readonly availability: AvailabilityRepository,
    private readonly audit: AuditService,
    private readonly policy: BookingPolicy,
  ) {}

  // --- customer: create -------------------------------------------------------

  /**
   * `POST /public/:slug/bookings`: on the tenant's slot grid, notice and
   * horizon; any calendar that offers the service when `staffId` is left
   * out. HELD for `HOLD_MINUTES` if the service takes a deposit (paid in
   * F10), else CONFIRMED.
   */
  async createOnline(
    slug: string,
    account: CustomerPrincipal,
    body: PublicCreateBookingDto,
    now: Date = new Date(),
  ): Promise<BookingRow> {
    const tenant = await this.tenants.findBySlug(slug);
    if (!tenant || tenant.status !== TenantStatus.ACTIVE) {
      throw new NotFoundException('Business not found');
    }
    return this.insert(tenant.id, now, async (tx) => {
      const service = await this.activeService(tenant.id, body.serviceId, tx);
      if (body.staffId) {
        await this.assertOffers(tenant.id, body.staffId, service.id, tx);
      }
      const customer = await this.customers.upsertForAccount(
        tenant.id,
        account,
        body.customer,
        tx,
      );
      return {
        tenant,
        service,
        staffId: body.staffId ?? null,
        startAt: body.startAt,
        slotRules: tenant,
        customer,
        priceMinor: service.priceMinor,
        depositMinor: service.depositMinor,
        waiveDeposit: false,
        source: BookingSource.ONLINE,
        notes: body.notes,
      };
    });
  }

  // --- staff: create, read ----------------------------------------------------

  /**
   * `POST /bookings`: any whole minute in the calendar's working hours from
   * now on (`STAFF_BOOKING_RULES`). Staff book only their own calendar.
   * `waiveDeposit` confirms at once (`depositWaived`, audited).
   */
  async createByStaff(
    body: StaffCreateBookingDto,
    now: Date = new Date(),
  ): Promise<BookingRow> {
    const subject = requireStaffSubject();
    enforce(this.policy.bookOnto(subject, body.staffId));
    if (body.waiveDeposit) enforce(this.policy.createWithoutDeposit(subject));
    const tenant = await this.currentTenant(subject.tenantId);
    return this.insert(tenant.id, now, async (tx) => {
      const service = await this.activeService(tenant.id, body.serviceId, tx);
      await this.assertOffers(tenant.id, body.staffId, service.id, tx);
      const customer = body.customerId
        ? await this.customers.findById(tenant.id, body.customerId, tx)
        : await this.customers.findOrCreateWalkIn(
            tenant.id,
            body.customer!,
            tx,
          );
      if (!customer) throw new NotFoundException('Customer not found');
      return {
        tenant,
        service,
        staffId: body.staffId,
        startAt: body.startAt,
        slotRules: STAFF_BOOKING_RULES,
        customer,
        priceMinor: service.priceMinor,
        depositMinor: service.depositMinor,
        waiveDeposit: body.waiveDeposit,
        source: BookingSource.STAFF,
        notes: body.notes,
      };
    });
  }

  /** `GET /bookings`: the calendar view, bookings overlapping `[from, to)`, scoped by A1. */
  async list(query: ListBookingsQuery): Promise<BookingRow[]> {
    if (!isBefore(query.from, query.to)) {
      throw new DomainError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.InvalidTimeRange,
        'to must be after from',
      );
    }
    if (
      isAfter(
        query.to,
        addDays(new UTCDate(query.from), MAX_BOOKING_RANGE_DAYS),
      )
    ) {
      throw new DomainError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.InvalidTimeRange,
        `List at most ${MAX_BOOKING_RANGE_DAYS} days at a time`,
      );
    }
    const subject = requireStaffSubject();
    return this.tenantPrisma.run(subject.tenantId, (tx) =>
      this.bookings.listRange(
        subject.tenantId,
        query,
        this.policy.scope(subject),
        tx,
      ),
    );
  }

  async get(id: string): Promise<BookingRow> {
    const subject = requireStaffSubject();
    return this.tenantPrisma.run(subject.tenantId, async (tx) => {
      const booking = await this.findOr404(subject.tenantId, id, tx);
      enforce(this.policy.read(subject, booking));
      return booking;
    });
  }

  // --- staff: changes ---------------------------------------------------------

  async rescheduleByStaff(
    id: string,
    body: RescheduleBookingDto,
    now: Date = new Date(),
  ): Promise<BookingRow> {
    const subject = requireStaffSubject();
    const tenant = await this.currentTenant(subject.tenantId);
    return this.move(tenant, id, body, STAFF_BOOKING_RULES, now, (booking) => {
      enforce(this.policy.change(subject, booking, tenant, now));
      enforce(this.policy.bookOnto(subject, body.staffId ?? booking.staffId));
    });
  }

  async cancelByStaff(
    id: string,
    body: CancelBookingDto,
    now: Date = new Date(),
  ): Promise<BookingRow> {
    const subject = requireStaffSubject();
    const tenant = await this.currentTenant(subject.tenantId);
    return this.cancel(tenant.id, id, body, now, (booking) =>
      enforce(this.policy.change(subject, booking, tenant, now)),
    );
  }

  /** `POST /bookings/:id/complete`: a CONFIRMED booking that has started. */
  async complete(id: string, now: Date = new Date()): Promise<BookingRow> {
    const subject = requireStaffSubject();
    const tenant = await this.currentTenant(subject.tenantId);
    return this.tenantPrisma.run(tenant.id, async (tx) => {
      const booking = await this.findOr404(tenant.id, id, tx);
      enforce(this.policy.complete(subject, booking, tenant, now));
      await this.applyOrConflict(
        tenant.id,
        booking,
        [BookingStatus.CONFIRMED],
        { status: BookingStatus.COMPLETED },
        tx,
      );
      await this.audit.record(tx, {
        tenantId: tenant.id,
        action: BookingAuditAction.COMPLETED,
        entityType: BOOKING_ENTITY,
        entityId: id,
        before: { status: booking.status },
        after: { status: BookingStatus.COMPLETED },
      });
      return this.findOr404(tenant.id, id, tx);
    });
  }

  /** `POST /bookings/:id/waive-deposit`: a live HELD booking becomes CONFIRMED without payment. */
  async waiveDeposit(id: string, now: Date = new Date()): Promise<BookingRow> {
    const subject = requireStaffSubject();
    return this.tenantPrisma.run(subject.tenantId, async (tx) => {
      const booking = await this.findOr404(subject.tenantId, id, tx);
      enforce(this.policy.waiveDeposit(subject, booking, now));
      const done = await this.bookings.updateIf(
        subject.tenantId,
        id,
        { version: booking.version, statuses: [BookingStatus.HELD] },
        {
          status: BookingStatus.CONFIRMED,
          depositWaived: true,
          holdExpiresAt: null,
        },
        tx,
      );
      if (!done) throw staleBooking();
      await this.audit.record(tx, {
        tenantId: subject.tenantId,
        action: BookingAuditAction.DEPOSIT_WAIVED,
        entityType: BOOKING_ENTITY,
        entityId: id,
        before: { status: booking.status, depositWaived: false },
        after: { status: BookingStatus.CONFIRMED, depositWaived: true },
      });
      return this.findOr404(subject.tenantId, id, tx);
    });
  }

  // --- customer: changes (the booking's tenant comes from MyBookingsService) ---

  async rescheduleByCustomer(
    subject: CustomerSubject,
    tenantId: string,
    id: string,
    body: RescheduleBookingDto,
    now: Date = new Date(),
  ): Promise<BookingRow> {
    const tenant = await this.currentTenant(tenantId);
    return this.move(tenant, id, body, tenant, now, (booking) =>
      enforce(this.policy.customerReschedule(subject, booking, tenant, now)),
    );
  }

  async cancelByCustomer(
    subject: CustomerSubject,
    tenantId: string,
    id: string,
    body: CancelBookingDto,
    now: Date = new Date(),
  ): Promise<BookingRow> {
    const tenant = await this.currentTenant(tenantId);
    return this.cancel(tenant.id, id, body, now, (booking) =>
      enforce(this.policy.customerCancel(subject, booking, tenant, now)),
    );
  }

  // --- the flows --------------------------------------------------------------

  /**
   * One transaction in `tenantId`: `prepare` resolves service, calendar and
   * customer; then the availability check, expiring lapsed holds, the insert
   * and the audit entry. A lost race inserts nothing: SLOT_TAKEN.
   */
  private insert(
    tenantId: string,
    now: Date,
    prepare: (tx: TenantTx) => Promise<NewBooking>,
  ): Promise<BookingRow> {
    return mapSlotTaken(() =>
      this.tenantPrisma.run(tenantId, async (tx) =>
        this.insertPlanned(await prepare(tx), now, tx),
      ),
    );
  }

  private async insertPlanned(
    plan: NewBooking,
    now: Date,
    tx: TenantTx,
  ): Promise<BookingRow> {
    const { tenant, service, startAt } = plan;
    const lengthMin = service.durationMin + service.bufferAfterMin;
    const staffId = await this.freeCalendar(
      {
        tenantId: tenant.id,
        serviceId: service.id,
        staffId: plan.staffId,
        startAt,
        lengthMin,
        slotRules: plan.slotRules,
      },
      now,
      tx,
    );
    const endAt = addMinutes(startAt, lengthMin);
    await this.bookings.expireOverlappingHolds(
      tenant.id,
      staffId,
      { startAt, endAt },
      now,
      tx,
    );

    const held = plan.depositMinor > 0 && !plan.waiveDeposit;
    const booking = await this.bookings.insertIfFree(
      {
        tenantId: tenant.id,
        staffId,
        serviceId: service.id,
        customerId: plan.customer.id,
        customerAccountId: plan.customer.customerAccountId,
        startAt,
        endAt,
        status: held ? BookingStatus.HELD : BookingStatus.CONFIRMED,
        holdExpiresAt: held ? addMinutes(now, HOLD_MINUTES) : null,
        // Snapshots: later price changes don't touch existing bookings.
        priceMinor: plan.priceMinor,
        depositMinor: plan.depositMinor,
        depositWaived: plan.depositMinor > 0 && plan.waiveDeposit,
        source: plan.source,
        notes: plan.notes ?? null,
      },
      tx,
    );
    // Someone else's booking committed (or is committing) into this time.
    if (!booking) throw slotTaken();
    await this.audit.record(tx, {
      tenantId: tenant.id,
      action: BookingAuditAction.CREATED,
      entityType: BOOKING_ENTITY,
      entityId: booking.id,
      after: {
        staffId,
        serviceId: service.id,
        customerId: plan.customer.id,
        startAt: booking.startAt.toISOString(),
        endAt: booking.endAt.toISOString(),
        status: booking.status,
        depositWaived: booking.depositWaived,
      },
    });
    // F13 adds the outbox event (`booking.held` / `booking.confirmed`) here,
    // in this transaction; F14 the confirmation email.
    return booking;
  }

  /**
   * Reschedule: same length, new start (and calendar), in one UPDATE that
   * also compares `version`. The exclusion constraint checks the new range
   * atomically: on 23P01 the transaction rolls back and the booking is as
   * it was. The deposit carries over.
   */
  private move(
    tenant: TenantView,
    id: string,
    body: RescheduleBookingDto,
    slotRules: SlotRules,
    now: Date,
    authorize: (booking: BookingRow) => void,
  ): Promise<BookingRow> {
    return mapSlotTaken(() =>
      this.tenantPrisma.run(tenant.id, async (tx) => {
        const booking = await this.findOr404(tenant.id, id, tx);
        authorize(booking);
        if (booking.version !== body.version) throw staleBooking();

        const staffId = body.staffId ?? booking.staffId;
        if (staffId !== booking.staffId) {
          await this.assertOffers(tenant.id, staffId, booking.serviceId, tx);
        }
        const lengthMin = differenceInMinutes(booking.endAt, booking.startAt);
        await this.freeCalendar(
          {
            tenantId: tenant.id,
            serviceId: booking.serviceId,
            staffId,
            startAt: body.startAt,
            lengthMin,
            slotRules,
            ignoreBookingId: booking.id,
          },
          now,
          tx,
        );
        const startAt = body.startAt;
        const endAt = addMinutes(startAt, lengthMin);
        await this.bookings.expireOverlappingHolds(
          tenant.id,
          staffId,
          { startAt, endAt },
          now,
          tx,
        );
        const done = await this.bookings.updateIf(
          tenant.id,
          id,
          { version: body.version, statuses: CHANGEABLE },
          { startAt, endAt, staffId },
          tx,
        );
        if (!done) throw staleBooking();
        await this.audit.record(tx, {
          tenantId: tenant.id,
          action: BookingAuditAction.RESCHEDULED,
          entityType: BOOKING_ENTITY,
          entityId: id,
          before: {
            startAt: booking.startAt.toISOString(),
            endAt: booking.endAt.toISOString(),
            ...(staffId !== booking.staffId && { staffId: booking.staffId }),
          },
          after: {
            startAt: startAt.toISOString(),
            endAt: endAt.toISOString(),
            ...(staffId !== booking.staffId && { staffId }),
          },
        });
        // F15 moves the reminders; F13 emits `booking.rescheduled`.
        return this.findOr404(tenant.id, id, tx);
      }),
    );
  }

  /** CANCELLED at once: the time is free again in the same commit. */
  private cancel(
    tenantId: string,
    id: string,
    body: CancelBookingDto,
    now: Date,
    authorize: (booking: BookingRow) => void,
  ): Promise<BookingRow> {
    return this.tenantPrisma.run(tenantId, async (tx) => {
      const booking = await this.findOr404(tenantId, id, tx);
      authorize(booking);
      await this.applyOrConflict(
        tenantId,
        booking,
        CHANGEABLE,
        {
          status: BookingStatus.CANCELLED,
          cancelledAt: now,
          cancelReason: body.reason ?? null,
          holdExpiresAt: null,
        },
        tx,
      );
      await this.audit.record(tx, {
        tenantId,
        action: BookingAuditAction.CANCELLED,
        entityType: BOOKING_ENTITY,
        entityId: id,
        before: { status: booking.status },
        after: { status: BookingStatus.CANCELLED },
        reason: body.reason,
      });
      // F10 refunds the deposit per the tenant's policy; F13 emits
      // `booking.cancelled`; F15 drops the reminders.
      return this.findOr404(tenantId, id, tx);
    });
  }

  /** A status change that must still find the booking as it was read. */
  private async applyOrConflict(
    tenantId: string,
    booking: BookingRow,
    statuses: BookingStatus[],
    data: Parameters<BookingsRepository['updateIf']>[3],
    tx: TenantTx,
  ): Promise<void> {
    const done = await this.bookings.updateIf(
      tenantId,
      booking.id,
      { version: booking.version, statuses },
      data,
      tx,
    );
    if (!done) throw staleBooking();
  }

  // --- helpers ----------------------------------------------------------------

  /**
   * The pre-check: is `[startAt, startAt + lengthMin)` free on the calendar
   * (or on any that offers the service), on the slot grid and within notice
   * and horizon? Returns the calendar; 409 `SLOT_UNAVAILABLE` otherwise.
   * Uses the availability query itself (F06), so the page and the booking
   * never disagree.
   */
  private async freeCalendar(
    args: {
      tenantId: string;
      serviceId: string;
      staffId: string | null;
      startAt: Date;
      lengthMin: number;
      slotRules: SlotRules;
      ignoreBookingId?: string;
    },
    now: Date,
    tx: TenantTx,
  ): Promise<string> {
    const slots = await this.availability.freeSlots(
      {
        tenantId: args.tenantId,
        serviceId: args.serviceId,
        staffId: args.staffId,
        durationMin: args.lengthMin,
        bufferAfterMin: 0,
        from: args.startAt,
        to: addMilliseconds(args.startAt, 1),
        now,
        slotStepMin: args.slotRules.slotStepMin,
        minNoticeMin: args.slotRules.minNoticeMin,
        maxHorizonDays: args.slotRules.maxHorizonDays,
        ignoreBookingId: args.ignoreBookingId,
      },
      tx,
    );
    const slot = slots.find((s) => isEqual(s.startsAt, args.startAt));
    if (!slot) {
      throw new DomainError(
        HttpStatus.CONFLICT,
        ErrorCode.SlotUnavailable,
        'That time is not available: pick another free time',
      );
    }
    return slot.staffId;
  }

  private async activeService(
    tenantId: string,
    serviceId: string,
    tx: TenantTx,
  ) {
    const service = await this.bookings.findBookableService(
      tenantId,
      serviceId,
      tx,
    );
    if (!service) throw new NotFoundException('Service not found');
    return service;
  }

  private async assertOffers(
    tenantId: string,
    staffId: string,
    serviceId: string,
    tx: TenantTx,
  ): Promise<void> {
    if (
      !(await this.availability.staffOffersService(
        tenantId,
        staffId,
        serviceId,
        tx,
      ))
    ) {
      throw new NotFoundException(
        'This staff member does not offer the service',
      );
    }
  }

  private async currentTenant(
    tenantId: string,
  ): Promise<TenantView & BookingRules> {
    const tenant = await this.tenants.findById(tenantId);
    if (!tenant) throw new NotFoundException('Business not found');
    return tenant;
  }

  private async findOr404(
    tenantId: string,
    id: string,
    tx: TenantTx,
  ): Promise<BookingRow> {
    const booking = await this.bookings.findById(tenantId, id, tx);
    if (!booking) throw new NotFoundException('Booking not found');
    return booking;
  }
}

function slotTaken(cause?: unknown): DomainError {
  return new DomainError(
    HttpStatus.CONFLICT,
    ErrorCode.SlotTaken,
    'Someone just booked that time: pick another',
    { cause },
  );
}

function staleBooking(): DomainError {
  return new DomainError(
    HttpStatus.CONFLICT,
    ErrorCode.StaleBooking,
    'The booking was changed by someone else: reload it and try again',
  );
}

/** Attempts at a booking write that keeps losing deadlocks before giving up. */
const MAX_WRITE_ATTEMPTS = 3;

/**
 * Runs a booking write transaction. Inserts don't raise on a taken slot
 * (`insertIfFree`); a reschedule's UPDATE does: 23P01 from
 * `booking_no_overlap` → 409 `SLOT_TAKEN`. A deadlock (concurrent writes
 * into the exclusion constraint can wait on each other) or serialization
 * failure runs the whole transaction again: by then the other side has committed or rolled back, so
 * the retry books, or fails the pre-check / constraint cleanly. Still
 * conflicting after the last attempt → `SLOT_TAKEN`.
 */
async function mapSlotTaken<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const retryable = isRetryableConflict(error);
      if (retryable && attempt < MAX_WRITE_ATTEMPTS) continue;
      if (retryable || isExclusionViolation(error)) throw slotTaken(error);
      throw error;
    }
  }
}
