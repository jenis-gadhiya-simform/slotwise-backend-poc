import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client.js';

type Tx = Prisma.TransactionClient;

export const serviceSelect = {
  id: true,
  name: true,
  durationMin: true,
  bufferAfterMin: true,
  priceMinor: true,
  depositMinor: true,
  active: true,
} as const;

export type ServiceRow = Prisma.ServiceGetPayload<{
  select: typeof serviceSelect;
}>;

export type ServiceData = Omit<ServiceRow, 'id'>;

/**
 * `service` and `staff_service` rows (F05, tenant tables: RLS applies).
 * Every method takes `tenantId` first and filters by it; run them inside
 * `TenantPrismaService.run()`.
 */
@Injectable()
export class ServicesRepository {
  async create(tenantId: string, data: ServiceData, tx: Tx) {
    return tx.service.create({
      data: { tenantId, ...data },
      select: serviceSelect,
    });
  }

  async findById(
    tenantId: string,
    id: string,
    tx: Tx,
  ): Promise<ServiceRow | null> {
    return tx.service.findFirst({
      where: { id, tenantId },
      select: serviceSelect,
    });
  }

  /** By name, then oldest first. */
  async list(
    tenantId: string,
    filter: { active?: boolean },
    tx: Tx,
  ): Promise<ServiceRow[]> {
    return tx.service.findMany({
      where: {
        tenantId,
        ...(filter.active !== undefined && { active: filter.active }),
      },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: serviceSelect,
    });
  }

  async update(
    tenantId: string,
    id: string,
    data: Partial<ServiceData>,
    tx: Tx,
  ): Promise<ServiceRow> {
    return tx.service.update({
      where: { id, tenantId },
      data,
      select: serviceSelect,
    });
  }

  /** The ids among `ids` that are active services of this tenant. */
  async findActiveIds(
    tenantId: string,
    ids: string[],
    tx: Tx,
  ): Promise<string[]> {
    if (ids.length === 0) return [];
    const rows = await tx.service.findMany({
      where: { tenantId, id: { in: ids }, active: true },
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  /** Services a calendar offers, active or not. */
  async listForStaff(
    tenantId: string,
    staffId: string,
    tx: Tx,
  ): Promise<ServiceRow[]> {
    return tx.service.findMany({
      where: { tenantId, staff: { some: { tenantId, staffId } } },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: serviceSelect,
    });
  }

  async listIdsForStaff(
    tenantId: string,
    staffId: string,
    tx: Tx,
  ): Promise<string[]> {
    const rows = await tx.staffService.findMany({
      where: { tenantId, staffId },
      orderBy: { serviceId: 'asc' },
      select: { serviceId: true },
    });
    return rows.map((row) => row.serviceId);
  }

  /** Replaces the set of services a calendar offers. */
  async replaceForStaff(
    tenantId: string,
    staffId: string,
    serviceIds: string[],
    tx: Tx,
  ): Promise<void> {
    await tx.staffService.deleteMany({ where: { tenantId, staffId } });
    if (serviceIds.length > 0) {
      await tx.staffService.createMany({
        data: serviceIds.map((serviceId) => ({ tenantId, staffId, serviceId })),
      });
    }
  }
}
