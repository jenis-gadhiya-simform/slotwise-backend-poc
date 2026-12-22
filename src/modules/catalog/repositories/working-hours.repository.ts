import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client.js';

type Tx = Prisma.TransactionClient;

export const workingHoursSelect = {
  id: true,
  weekday: true,
  startTime: true,
  durationMin: true,
  validFrom: true,
  validTo: true,
} as const;

export type WorkingHoursRow = Prisma.WorkingHoursGetPayload<{
  select: typeof workingHoursSelect;
}>;

export type WorkingHoursData = Omit<WorkingHoursRow, 'id'>;

/** `working_hours` rows (F05, tenant table: RLS applies). */
@Injectable()
export class WorkingHoursRepository {
  /** Monday first, then by start time. */
  async listForStaff(
    tenantId: string,
    staffId: string,
    tx: Tx,
  ): Promise<WorkingHoursRow[]> {
    return tx.workingHours.findMany({
      where: { tenantId, staffId },
      orderBy: [{ weekday: 'asc' }, { startTime: 'asc' }, { id: 'asc' }],
      select: workingHoursSelect,
    });
  }

  /** Replaces the calendar's whole week. */
  async replaceForStaff(
    tenantId: string,
    staffId: string,
    rows: WorkingHoursData[],
    tx: Tx,
  ): Promise<void> {
    await tx.workingHours.deleteMany({ where: { tenantId, staffId } });
    if (rows.length > 0) {
      await tx.workingHours.createMany({
        data: rows.map((row) => ({ tenantId, staffId, ...row })),
      });
    }
  }
}
