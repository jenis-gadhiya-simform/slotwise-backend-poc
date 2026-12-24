import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { UTCDate } from '@date-fns/utc';
import { addDays, isAfter, isBefore } from 'date-fns';
import { TenantStatus } from '../../generated/prisma/client.js';
import { TenantPrismaService } from '../../shared/database/tenant-prisma.service.js';
import { DomainError, ErrorCode } from '../../shared/errors/domain-error.js';
import { toUtcIso } from '../../shared/time/time.js';
import { TenantsRepository } from '../tenancy/repositories/tenants.repository.js';
import type { AvailabilityQueryDto } from './availability.schemas.js';
import { MAX_AVAILABILITY_RANGE_DAYS } from './availability.types.js';
import { AvailabilityRepository } from './repositories/availability.repository.js';

export interface AvailabilityResponse {
  items: { startsAt: string; staffId: string }[];
}

/**
 * Free-slot search (F06): which start times can take this service, on one
 * calendar or any, between two UTC instants. The interval maths runs in
 * PostgreSQL (`AvailabilityRepository`); this checks the request and the
 * tenant's settings (step, minimum notice, horizon).
 */
@Injectable()
export class AvailabilityService {
  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    private readonly tenants: TenantsRepository,
    private readonly availability: AvailabilityRepository,
  ) {}

  /**
   * `GET /public/:slug/services`: what the booking page can offer. Buffers
   * stay internal; `staffIds` lets the page offer "anyone" or a person.
   */
  async publicServices(slug: string) {
    const tenant = await this.activeTenant(slug);
    const items = await this.tenantPrisma.run(tenant.id, (tx) =>
      this.availability.listPublicServices(tenant.id, tx),
    );
    return { items };
  }

  async search(
    slug: string,
    query: AvailabilityQueryDto,
    now: Date = new Date(),
  ): Promise<AvailabilityResponse> {
    assertSearchRange(query.from, query.to);
    const tenant = await this.activeTenant(slug);

    const slots = await this.tenantPrisma.run(tenant.id, async (tx) => {
      const service = await this.availability.findActiveService(
        tenant.id,
        query.serviceId,
        tx,
      );
      if (!service) throw new NotFoundException('Service not found');
      if (
        query.staffId &&
        !(await this.availability.staffOffersService(
          tenant.id,
          query.staffId,
          query.serviceId,
          tx,
        ))
      ) {
        throw new NotFoundException(
          'This staff member does not offer the service',
        );
      }
      return this.availability.freeSlots(
        {
          tenantId: tenant.id,
          serviceId: query.serviceId,
          staffId: query.staffId ?? null,
          durationMin: service.durationMin,
          bufferAfterMin: service.bufferAfterMin,
          from: query.from,
          to: query.to,
          now,
          slotStepMin: tenant.slotStepMin,
          minNoticeMin: tenant.minNoticeMin,
          maxHorizonDays: tenant.maxHorizonDays,
        },
        tx,
      );
    });

    return {
      items: slots.map((slot) => ({
        startsAt: toUtcIso(slot.startsAt),
        staffId: slot.staffId,
      })),
    };
  }

  /** Unknown and suspended businesses are the same 404 on public pages. */
  private async activeTenant(slug: string) {
    const tenant = await this.tenants.findBySlug(slug);
    if (!tenant || tenant.status !== TenantStatus.ACTIVE) {
      throw new NotFoundException('Business not found');
    }
    return tenant;
  }
}

/** `to` after `from`, at most 31 days apart: otherwise 422 `INVALID_TIME_RANGE`. */
export function assertSearchRange(from: Date, to: Date): void {
  if (!isBefore(from, to)) {
    throw new DomainError(
      HttpStatus.UNPROCESSABLE_ENTITY,
      ErrorCode.InvalidTimeRange,
      'to must be after from',
    );
  }
  if (isAfter(to, addDays(new UTCDate(from), MAX_AVAILABILITY_RANGE_DAYS))) {
    throw new DomainError(
      HttpStatus.UNPROCESSABLE_ENTITY,
      ErrorCode.InvalidTimeRange,
      `Search at most ${MAX_AVAILABILITY_RANGE_DAYS} days at a time`,
    );
  }
}
