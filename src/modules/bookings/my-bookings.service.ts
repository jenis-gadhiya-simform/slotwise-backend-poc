import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { z } from 'zod';
import type { CustomerSubject } from '../../shared/context/subject.js';
import { TenantPrismaService } from '../../shared/database/tenant-prisma.service.js';
import { utcInstantSchema } from '../../shared/time/time.js';
import { enforce } from '../authorization/decision.js';
import { BookingPolicy } from '../authorization/policies/booking.policy.js';
import { TenantsRepository } from '../tenancy/repositories/tenants.repository.js';
import {
  type CancelBookingDto,
  type MyBookingsQuery,
  MyBookingsWhen,
  type RescheduleBookingDto,
} from './bookings.schemas.js';
import { BookingsService } from './bookings.service.js';
import {
  type CustomerBookingView,
  customerBookingView,
} from './booking.views.js';
import {
  type BookingKey,
  type BookingRow,
  BookingsRepository,
  type OwnBookingRow,
} from './repositories/bookings.repository.js';

const cursorSchema = z.object({ s: utcInstantSchema, i: z.uuid() });

function encodeCursor(row: BookingKey): string {
  return Buffer.from(
    JSON.stringify({ s: row.startAt.toISOString(), i: row.id }),
  ).toString('base64url');
}

function decodeCursor(cursor: string): BookingKey {
  try {
    const parsed = cursorSchema.parse(
      JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')),
    );
    return { startAt: parsed.s, id: parsed.i };
  } catch {
    throw new BadRequestException('Invalid cursor');
  }
}

/**
 * A customer's bookings across businesses (`/me/bookings`, F07). Reads run
 * under `own_bookings` (`runAsCustomer`), so they only ever see the
 * account's rows; names come from each booking's business. Changes find the
 * booking's business that way, then run in it (`BookingsService`), where
 * the policy checks ownership again (A2) with the business's rules.
 */
@Injectable()
export class MyBookingsService {
  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    private readonly tenants: TenantsRepository,
    private readonly bookingsRepo: BookingsRepository,
    private readonly bookings: BookingsService,
    private readonly policy: BookingPolicy,
  ) {}

  async list(
    subject: CustomerSubject,
    query: MyBookingsQuery,
    now: Date = new Date(),
  ): Promise<{ items: CustomerBookingView[]; nextCursor: string | null }> {
    const rows = await this.tenantPrisma.runAsCustomer(
      subject.accountId,
      (tx) =>
        this.bookingsRepo.listForAccount(
          subject.accountId,
          {
            upcoming: query.when === MyBookingsWhen.UPCOMING,
            now,
            after: query.cursor ? decodeCursor(query.cursor) : undefined,
            take: query.limit + 1,
          },
          tx,
        ),
    );
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      items: await this.withNames(page, now),
      nextCursor: rows.length > query.limit && last ? encodeCursor(last) : null,
    };
  }

  async get(
    subject: CustomerSubject,
    id: string,
    now: Date = new Date(),
  ): Promise<CustomerBookingView> {
    const row = await this.own(subject, id);
    const [view] = await this.withNames([row], now);
    return view;
  }

  async reschedule(
    subject: CustomerSubject,
    id: string,
    body: RescheduleBookingDto,
    now: Date = new Date(),
  ): Promise<CustomerBookingView> {
    const row = await this.own(subject, id);
    const updated = await this.bookings.rescheduleByCustomer(
      subject,
      row.tenantId,
      id,
      body,
      now,
    );
    return this.fromStaffRow(updated, now);
  }

  async cancel(
    subject: CustomerSubject,
    id: string,
    body: CancelBookingDto,
    now: Date = new Date(),
  ): Promise<CustomerBookingView> {
    const row = await this.own(subject, id);
    const updated = await this.bookings.cancelByCustomer(
      subject,
      row.tenantId,
      id,
      body,
      now,
    );
    return this.fromStaffRow(updated, now);
  }

  /** A booking row read in its business (create, changes) as the customer sees it. */
  async fromStaffRow(row: BookingRow, now: Date): Promise<CustomerBookingView> {
    const [business] = await this.tenants.findNames([row.tenantId]);
    return customerBookingView(
      row,
      {
        business: { slug: business.slug, name: business.name },
        staff: row.staff,
        service: row.service,
      },
      now,
    );
  }

  /** The account's booking, or 404 (A2: someone else's is not found either). */
  private async own(
    subject: CustomerSubject,
    id: string,
  ): Promise<OwnBookingRow> {
    const row = await this.tenantPrisma.runAsCustomer(subject.accountId, (tx) =>
      this.bookingsRepo.findForAccount(subject.accountId, id, tx),
    );
    if (!row) throw new NotFoundException('Booking not found');
    enforce(this.policy.customerRead(subject, row));
    return row;
  }

  /** Business, staff and service names, read per business under its RLS. */
  private async withNames(
    rows: OwnBookingRow[],
    now: Date,
  ): Promise<CustomerBookingView[]> {
    const tenantIds = [...new Set(rows.map((r) => r.tenantId))];
    const [businesses, perTenant] = await Promise.all([
      this.tenants.findNames(tenantIds),
      Promise.all(
        tenantIds.map((tenantId) => {
          const mine = rows.filter((r) => r.tenantId === tenantId);
          return this.tenantPrisma.run(tenantId, (tx) =>
            this.bookingsRepo.names(
              tenantId,
              {
                staffIds: [...new Set(mine.map((r) => r.staffId))],
                serviceIds: [...new Set(mine.map((r) => r.serviceId))],
              },
              tx,
            ),
          );
        }),
      ),
    ]);
    const business = new Map(businesses.map((b) => [b.id, b]));
    const staff = new Map(
      perTenant.flatMap((t) => t.staff).map((s) => [s.id, s]),
    );
    const services = new Map(
      perTenant.flatMap((t) => t.services).map((s) => [s.id, s]),
    );
    return rows.map((row) => {
      const b = business.get(row.tenantId);
      return customerBookingView(
        row,
        {
          business: { slug: b?.slug ?? '', name: b?.name ?? '' },
          staff: staff.get(row.staffId) ?? null,
          service: services.get(row.serviceId) ?? null,
        },
        now,
      );
    });
  }
}
