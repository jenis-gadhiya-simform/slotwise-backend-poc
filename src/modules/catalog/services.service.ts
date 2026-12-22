import { Injectable, NotFoundException } from '@nestjs/common';
import { TenantPrismaService } from '../../shared/database/tenant-prisma.service.js';
import { AuditService } from '../audit/audit.service.js';
import { requireStaffSubject } from '../authorization/current-subject.js';
import { StaffRepository } from '../tenancy/repositories/staff.repository.js';
import {
  assertDepositWithinPrice,
  auditChanges,
  auditSnapshot,
} from './catalog.rules.js';
import type {
  CreateServiceDto,
  ListServicesQuery,
  ReplaceStaffServicesDto,
  UpdateServiceDto,
} from './catalog.schemas.js';
import {
  type ServiceRow,
  ServicesRepository,
} from './repositories/services.repository.js';

/** A service as the API returns it. Money in integer paise. */
export type ServiceView = ServiceRow;

const SERVICE_FIELDS = [
  'name',
  'durationMin',
  'bufferAfterMin',
  'priceMinor',
  'depositMinor',
  'active',
] as const satisfies readonly (keyof ServiceRow)[];

/**
 * The catalog (F05): what the business sells and which calendars offer it.
 * Reads are open to any member; changes are Owner/Manager (`@Roles` on the
 * controller).
 */
@Injectable()
export class ServicesService {
  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    private readonly services: ServicesRepository,
    private readonly staff: StaffRepository,
    private readonly audit: AuditService,
  ) {}

  async list(query: ListServicesQuery): Promise<ServiceView[]> {
    const { tenantId } = requireStaffSubject();
    return this.tenantPrisma.run(tenantId, (tx) =>
      this.services.list(tenantId, { active: query.active }, tx),
    );
  }

  async get(id: string): Promise<ServiceView> {
    const { tenantId } = requireStaffSubject();
    const service = await this.tenantPrisma.run(tenantId, (tx) =>
      this.services.findById(tenantId, id, tx),
    );
    if (!service) throw new NotFoundException('Service not found');
    return service;
  }

  async create(dto: CreateServiceDto): Promise<ServiceView> {
    const { tenantId } = requireStaffSubject();
    assertDepositWithinPrice(dto);
    return this.tenantPrisma.run(tenantId, async (tx) => {
      const created = await this.services.create(tenantId, dto, tx);
      await this.audit.record(tx, {
        tenantId,
        action: 'service.created',
        entityType: 'service',
        entityId: created.id,
        after: auditSnapshot(created, SERVICE_FIELDS),
      });
      // F16: bump the tenant's availability cache version.
      return created;
    });
  }

  async update(id: string, dto: UpdateServiceDto): Promise<ServiceView> {
    const { tenantId } = requireStaffSubject();
    return this.tenantPrisma.run(tenantId, async (tx) => {
      const current = await this.services.findById(tenantId, id, tx);
      if (!current) throw new NotFoundException('Service not found');
      assertDepositWithinPrice({ ...current, ...dto });

      const updated = await this.services.update(tenantId, id, dto, tx);
      const changes = auditChanges(current, updated, SERVICE_FIELDS);
      if (Object.keys(changes.after).length > 0) {
        await this.audit.record(tx, {
          tenantId,
          action: 'service.updated',
          entityType: 'service',
          entityId: id,
          ...changes,
        });
      }
      // F16: bump the tenant's availability cache version.
      return updated;
    });
  }

  /**
   * Services are never deleted (future bookings keep theirs): deactivating
   * hides it from the catalog and from availability. Idempotent.
   */
  async deactivate(id: string): Promise<void> {
    const { tenantId } = requireStaffSubject();
    await this.tenantPrisma.run(tenantId, async (tx) => {
      const current = await this.services.findById(tenantId, id, tx);
      if (!current) throw new NotFoundException('Service not found');
      if (!current.active) return;
      await this.services.update(tenantId, id, { active: false }, tx);
      await this.audit.record(tx, {
        tenantId,
        action: 'service.deactivated',
        entityType: 'service',
        entityId: id,
        before: { active: true },
        after: { active: false },
      });
      // F16: bump the tenant's availability cache version.
    });
  }

  async listForStaff(staffId: string): Promise<ServiceView[]> {
    const { tenantId } = requireStaffSubject();
    return this.tenantPrisma.run(tenantId, async (tx) => {
      const calendar = await this.staff.findById(tenantId, staffId, tx);
      if (!calendar) throw new NotFoundException('Staff not found');
      return this.services.listForStaff(tenantId, staffId, tx);
    });
  }

  /**
   * Replaces the set of services a calendar offers. Every id must be an
   * active service of this business (404 otherwise, naming the first one).
   */
  async replaceForStaff(
    staffId: string,
    dto: ReplaceStaffServicesDto,
  ): Promise<ServiceView[]> {
    const { tenantId } = requireStaffSubject();
    return this.tenantPrisma.run(tenantId, async (tx) => {
      if (!(await this.staff.lockById(tenantId, staffId, tx))) {
        throw new NotFoundException('Staff not found');
      }
      const known = new Set(
        await this.services.findActiveIds(tenantId, dto.serviceIds, tx),
      );
      const unknown = dto.serviceIds.find((id) => !known.has(id));
      if (unknown) {
        throw new NotFoundException(`Service ${unknown} not found or inactive`);
      }

      const before = await this.services.listIdsForStaff(tenantId, staffId, tx);
      await this.services.replaceForStaff(
        tenantId,
        staffId,
        dto.serviceIds,
        tx,
      );
      const after = [...dto.serviceIds].sort();
      if (before.join() !== after.join()) {
        await this.audit.record(tx, {
          tenantId,
          action: 'staff.services_replaced',
          entityType: 'staff',
          entityId: staffId,
          before: { serviceIds: before },
          after: { serviceIds: after },
        });
      }
      // F16: bump this calendar's availability cache version.
      return this.services.listForStaff(tenantId, staffId, tx);
    });
  }
}
