import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client.js';

type Tx = Prisma.TransactionClient;

export const timeOffSelect = {
  id: true,
  staffId: true,
  startsAt: true,
  endsAt: true,
  reason: true,
} as const;

export type TimeOffRow = Prisma.TimeOffGetPayload<{
  select: typeof timeOffSelect;
}>;

export type TimeOffData = Pick<TimeOffRow, 'startsAt' | 'endsAt' | 'reason'>;

/** `time_off` rows (F05, tenant table: RLS applies). */
@Injectable()
export class TimeOffRepository {
  async create(
    tenantId: string,
    staffId: string,
    data: TimeOffData,
    tx: Tx,
  ): Promise<TimeOffRow> {
    return tx.timeOff.create({
      data: { tenantId, staffId, ...data },
      select: timeOffSelect,
    });
  }

  async findById(
    tenantId: string,
    staffId: string,
    id: string,
    tx: Tx,
  ): Promise<TimeOffRow | null> {
    return tx.timeOff.findFirst({
      where: { id, tenantId, staffId },
      select: timeOffSelect,
    });
  }

  /** Entries overlapping `[from, to)` (either bound optional), earliest first. */
  async list(
    tenantId: string,
    staffId: string,
    range: { from?: Date; to?: Date },
    tx: Tx,
  ): Promise<TimeOffRow[]> {
    return tx.timeOff.findMany({
      where: {
        tenantId,
        staffId,
        ...(range.from && { endsAt: { gt: range.from } }),
        ...(range.to && { startsAt: { lt: range.to } }),
      },
      orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
      select: timeOffSelect,
    });
  }

  async update(
    tenantId: string,
    id: string,
    data: Partial<TimeOffData>,
    tx: Tx,
  ): Promise<TimeOffRow> {
    return tx.timeOff.update({
      where: { id, tenantId },
      data,
      select: timeOffSelect,
    });
  }

  async delete(tenantId: string, id: string, tx: Tx): Promise<void> {
    await tx.timeOff.delete({ where: { id, tenantId }, select: { id: true } });
  }
}
