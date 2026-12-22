import { Injectable, NotFoundException } from '@nestjs/common';
import { TenantPrismaService } from '../../shared/database/tenant-prisma.service.js';
import { AuditService } from '../audit/audit.service.js';
import { requireStaffSubject } from '../authorization/current-subject.js';
import {
  assertTimeRange,
  auditChanges,
  auditSnapshot,
} from './catalog.rules.js';
import {
  type CreateHolidayDto,
  MAX_HOLIDAY_DAYS,
  type RangeQuery,
  type UpdateHolidayDto,
} from './catalog.schemas.js';
import {
  type HolidayRow,
  HolidaysRepository,
} from './repositories/holidays.repository.js';

export type HolidayView = HolidayRow;

const HOLIDAY_FIELDS = ['name', 'startsAt', 'endsAt'] as const;

/**
 * Business-wide closures (F05), stored as a UTC range: the frontend sends
 * the local day(s) as `[startsAt, endsAt)` in UTC.
 */
@Injectable()
export class HolidaysService {
  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    private readonly holidays: HolidaysRepository,
    private readonly audit: AuditService,
  ) {}

  async list(query: RangeQuery): Promise<HolidayView[]> {
    const { tenantId } = requireStaffSubject();
    return this.tenantPrisma.run(tenantId, (tx) =>
      this.holidays.list(tenantId, query, tx),
    );
  }

  async create(dto: CreateHolidayDto): Promise<HolidayView> {
    const { tenantId } = requireStaffSubject();
    assertTimeRange(dto, MAX_HOLIDAY_DAYS);
    return this.tenantPrisma.run(tenantId, async (tx) => {
      // F07: overlapping CONFIRMED bookings → 409 CONFLICTS_WITH_BOOKINGS
      // unless ?force=true (bookings flagged, not cancelled).
      const created = await this.holidays.create(tenantId, dto, tx);
      await this.audit.record(tx, {
        tenantId,
        action: 'holiday.created',
        entityType: 'holiday',
        entityId: created.id,
        after: auditSnapshot(created, HOLIDAY_FIELDS),
      });
      // F16: bump the tenant's availability cache version.
      return created;
    });
  }

  async update(id: string, dto: UpdateHolidayDto): Promise<HolidayView> {
    const { tenantId } = requireStaffSubject();
    return this.tenantPrisma.run(tenantId, async (tx) => {
      const current = await this.holidays.findById(tenantId, id, tx);
      if (!current) throw new NotFoundException('Holiday not found');
      assertTimeRange({ ...current, ...dto }, MAX_HOLIDAY_DAYS);

      const updated = await this.holidays.update(tenantId, id, dto, tx);
      const changes = auditChanges(current, updated, HOLIDAY_FIELDS);
      if (Object.keys(changes.after).length > 0) {
        await this.audit.record(tx, {
          tenantId,
          action: 'holiday.updated',
          entityType: 'holiday',
          entityId: id,
          ...changes,
        });
      }
      // F16: bump the tenant's availability cache version.
      return updated;
    });
  }

  async delete(id: string): Promise<void> {
    const { tenantId } = requireStaffSubject();
    await this.tenantPrisma.run(tenantId, async (tx) => {
      const current = await this.holidays.findById(tenantId, id, tx);
      if (!current) throw new NotFoundException('Holiday not found');
      await this.holidays.delete(tenantId, id, tx);
      await this.audit.record(tx, {
        tenantId,
        action: 'holiday.deleted',
        entityType: 'holiday',
        entityId: id,
        before: auditSnapshot(current, HOLIDAY_FIELDS),
      });
      // F16: bump the tenant's availability cache version.
    });
  }
}
