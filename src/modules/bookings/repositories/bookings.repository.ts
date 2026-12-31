import { randomUUIDv7 } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  type BookingSource,
  BookingStatus,
  Prisma,
} from '../../../generated/prisma/client.js';

type Tx = Prisma.TransactionClient;

/** What the staff API returns for a booking. */
export const bookingSelect = {
  id: true,
  tenantId: true,
  staffId: true,
  serviceId: true,
  customerId: true,
  customerAccountId: true,
  startAt: true,
  endAt: true,
  status: true,
  holdExpiresAt: true,
  priceMinor: true,
  depositMinor: true,
  depositWaived: true,
  source: true,
  notes: true,
  version: true,
  cancelledAt: true,
  cancelReason: true,
  createdAt: true,
  staff: { select: { id: true, displayName: true } },
  service: { select: { id: true, name: true, durationMin: true } },
  customer: {
    select: { id: true, name: true, email: true, phoneE164: true },
  },
} as const satisfies Prisma.BookingSelect;

export type BookingRow = Prisma.BookingGetPayload<{
  select: typeof bookingSelect;
}>;

/**
 * A customer's own booking, read under `own_bookings` (no tenant set), so
 * scalars only: joined staff/service rows would be hidden by their RLS.
 */
export const ownBookingSelect = {
  id: true,
  tenantId: true,
  staffId: true,
  serviceId: true,
  customerAccountId: true,
  startAt: true,
  endAt: true,
  status: true,
  holdExpiresAt: true,
  priceMinor: true,
  depositMinor: true,
  notes: true,
  version: true,
  cancelledAt: true,
  createdAt: true,
} as const satisfies Prisma.BookingSelect;

export type OwnBookingRow = Prisma.BookingGetPayload<{
  select: typeof ownBookingSelect;
}>;

/** `(startAt, id)` of the last row of a page. */
export interface BookingKey {
  startAt: Date;
  id: string;
}

/**
 * Bookings (F07). Tenant methods run inside `TenantPrismaService.run()` and
 * take `tenantId` first; the `…ForAccount` methods run inside
 * `runAsCustomer()` and see only that account's bookings.
 */
@Injectable()
export class BookingsRepository {
  findById(tenantId: string, id: string, tx: Tx): Promise<BookingRow | null> {
    return tx.booking.findFirst({
      where: { id, tenantId },
      select: bookingSelect,
    });
  }

  /** Bookings overlapping `[from, to)`, by start. `scope` is the policy's filter (A1). */
  listRange(
    tenantId: string,
    range: { from: Date; to: Date; staffId?: string },
    scope: Prisma.BookingWhereInput,
    tx: Tx,
  ): Promise<BookingRow[]> {
    return tx.booking.findMany({
      where: {
        AND: [
          scope,
          {
            tenantId,
            ...(range.staffId && { staffId: range.staffId }),
            startAt: { lt: range.to },
            endAt: { gt: range.from },
          },
        ],
      },
      orderBy: [{ startAt: 'asc' }, { id: 'asc' }],
      select: bookingSelect,
    });
  }

  /** An active service with what a booking snapshots from it. */
  findBookableService(tenantId: string, serviceId: string, tx: Tx) {
    return tx.service.findFirst({
      where: { id: serviceId, tenantId, active: true },
      select: {
        id: true,
        durationMin: true,
        bufferAfterMin: true,
        priceMinor: true,
        depositMinor: true,
      },
    });
  }

  /**
   * Inserts the booking unless `booking_no_overlap` says its time is taken:
   * `INSERT … ON CONFLICT DO NOTHING`, null when nothing was inserted. Not a
   * plain INSERT: concurrent plain inserts into an exclusion constraint wait
   * on each other's uncommitted rows and deadlock (Postgres breaks each
   * after `deadlock_timeout`, 1 s); ON CONFLICT's speculative insertion backs
   * off instead. See docs/perf/concurrency.md.
   */
  async insertIfFree(
    data: {
      tenantId: string;
      staffId: string;
      serviceId: string;
      customerId: string;
      customerAccountId: string | null;
      startAt: Date;
      endAt: Date;
      status: BookingStatus;
      holdExpiresAt: Date | null;
      priceMinor: number;
      depositMinor: number;
      depositWaived: boolean;
      source: BookingSource;
      notes: string | null;
    },
    tx: Tx,
  ): Promise<BookingRow | null> {
    const id = randomUUIDv7();
    const inserted = await tx.$executeRaw(Prisma.sql`
      INSERT INTO booking (
        id, tenant_id, staff_id, service_id, customer_id, customer_account_id,
        start_at, end_at, status, hold_expires_at, price_minor, deposit_minor,
        deposit_waived, source, notes, updated_at
      ) VALUES (
        ${id}::uuid, ${data.tenantId}::uuid, ${data.staffId}::uuid,
        ${data.serviceId}::uuid, ${data.customerId}::uuid,
        ${data.customerAccountId}::uuid,
        ${data.startAt}::timestamptz, ${data.endAt}::timestamptz,
        ${data.status}::booking_status, ${data.holdExpiresAt}::timestamptz,
        ${data.priceMinor}, ${data.depositMinor}, ${data.depositWaived},
        ${data.source}::booking_source, ${data.notes}, now()
      )
      ON CONFLICT DO NOTHING`);
    if (inserted === 0) return null;
    return this.findById(data.tenantId, id, tx);
  }

  /**
   * Marks HELD bookings of `staffId` whose hold ended by `now` and that
   * overlap `[startAt, endAt)` as EXPIRED, so `booking_no_overlap` (which
   * can't read the clock) stops counting them. Run in the transaction that
   * then inserts or moves a booking into that time.
   */
  async expireOverlappingHolds(
    tenantId: string,
    staffId: string,
    range: { startAt: Date; endAt: Date },
    now: Date,
    tx: Tx,
  ): Promise<number> {
    const { count } = await tx.booking.updateMany({
      where: {
        tenantId,
        staffId,
        status: BookingStatus.HELD,
        holdExpiresAt: { lte: now },
        startAt: { lt: range.endAt },
        endAt: { gt: range.startAt },
      },
      data: { status: BookingStatus.EXPIRED, version: { increment: 1 } },
    });
    return count;
  }

  /**
   * Compare-and-set: applies `data` (and bumps `version`) only if the
   * booking still has `version` and one of `statuses`. False = someone got
   * there first.
   */
  async updateIf(
    tenantId: string,
    id: string,
    expected: { version?: number; statuses: BookingStatus[] },
    data: Prisma.BookingUncheckedUpdateManyInput,
    tx: Tx,
  ): Promise<boolean> {
    const { count } = await tx.booking.updateMany({
      where: {
        id,
        tenantId,
        status: { in: expected.statuses },
        ...(expected.version !== undefined && { version: expected.version }),
      },
      data: { ...data, version: { increment: 1 } },
    });
    return count === 1;
  }

  // --- customer account (own_bookings) ----------------------------------------

  findForAccount(
    accountId: string,
    id: string,
    tx: Tx,
  ): Promise<OwnBookingRow | null> {
    return tx.booking.findFirst({
      where: { id, customerAccountId: accountId },
      select: ownBookingSelect,
    });
  }

  /**
   * One page of the account's bookings: upcoming (start ≥ now) soonest
   * first, or past latest first, keyset on `(startAt, id)`.
   */
  listForAccount(
    accountId: string,
    page: { upcoming: boolean; now: Date; after?: BookingKey; take: number },
    tx: Tx,
  ): Promise<OwnBookingRow[]> {
    const { upcoming, now, after, take } = page;
    const direction = upcoming ? 'asc' : 'desc';
    const beyond = upcoming ? 'gt' : 'lt';
    return tx.booking.findMany({
      where: {
        customerAccountId: accountId,
        startAt: upcoming ? { gte: now } : { lt: now },
        ...(after && {
          OR: [
            { startAt: { [beyond]: after.startAt } },
            { startAt: after.startAt, id: { [beyond]: after.id } },
          ],
        }),
      },
      orderBy: [{ startAt: direction }, { id: direction }],
      take,
      select: ownBookingSelect,
    });
  }

  // --- names for customer views ----------------------------------------------

  /** Staff and service names of one tenant, for the customer's list. */
  async names(
    tenantId: string,
    ids: { staffIds: string[]; serviceIds: string[] },
    tx: Tx,
  ) {
    const [staff, services] = await Promise.all([
      tx.staff.findMany({
        where: { tenantId, id: { in: ids.staffIds } },
        select: { id: true, displayName: true },
      }),
      tx.service.findMany({
        where: { tenantId, id: { in: ids.serviceIds } },
        select: { id: true, name: true, durationMin: true },
      }),
    ]);
    return { staff, services };
  }
}
