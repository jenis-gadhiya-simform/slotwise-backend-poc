import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client.js';

type Tx = Prisma.TransactionClient;

export const holidaySelect = {
  id: true,
  name: true,
  startsAt: true,
  endsAt: true,
} as const;

export type HolidayRow = Prisma.HolidayGetPayload<{
  select: typeof holidaySelect;
}>;

export type HolidayData = Omit<HolidayRow, 'id'>;

/** `holiday` rows (F05, tenant table: RLS applies). */
@Injectable()
export class HolidaysRepository {
  async create(
    tenantId: string,
    data: HolidayData,
    tx: Tx,
  ): Promise<HolidayRow> {
    return tx.holiday.create({
      data: { tenantId, ...data },
      select: holidaySelect,
    });
  }

  async findById(
    tenantId: string,
    id: string,
    tx: Tx,
  ): Promise<HolidayRow | null> {
    return tx.holiday.findFirst({
      where: { id, tenantId },
      select: holidaySelect,
    });
  }

  /** Holidays overlapping `[from, to)` (either bound optional), earliest first. */
  async list(
    tenantId: string,
    range: { from?: Date; to?: Date },
    tx: Tx,
  ): Promise<HolidayRow[]> {
    return tx.holiday.findMany({
      where: {
        tenantId,
        ...(range.from && { endsAt: { gt: range.from } }),
        ...(range.to && { startsAt: { lt: range.to } }),
      },
      orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
      select: holidaySelect,
    });
  }

  async update(
    tenantId: string,
    id: string,
    data: Partial<HolidayData>,
    tx: Tx,
  ): Promise<HolidayRow> {
    return tx.holiday.update({
      where: { id, tenantId },
      data,
      select: holidaySelect,
    });
  }

  async delete(tenantId: string, id: string, tx: Tx): Promise<void> {
    await tx.holiday.delete({ where: { id, tenantId }, select: { id: true } });
  }
}
