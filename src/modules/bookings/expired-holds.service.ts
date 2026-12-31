import { Injectable, Logger } from '@nestjs/common';
import { BookingStatus } from '../../generated/prisma/client.js';
import { AdminPrismaService } from '../../shared/database/prisma.service.js';

/**
 * Housekeeping for HELD bookings whose hold ran out (F07): marks them
 * EXPIRED across every business. Correctness never waits for it (reads treat
 * a lapsed hold as EXPIRED and writes expire overlapping ones first); it
 * keeps the table honest for lists, reports and the partial indexes.
 * Run by the maintenance queue (`MaintenanceJob.EXPIRE_HOLDS`). Idempotent.
 */
@Injectable()
export class ExpiredHoldsService {
  private readonly logger = new Logger(ExpiredHoldsService.name);

  constructor(private readonly admin: AdminPrismaService) {}

  async sweep(now: Date = new Date()): Promise<{ expired: number }> {
    const { count } = await this.admin.booking.updateMany({
      where: { status: BookingStatus.HELD, holdExpiresAt: { lte: now } },
      data: { status: BookingStatus.EXPIRED, version: { increment: 1 } },
    });
    if (count > 0) this.logger.log({ expired: count }, 'Expired lapsed holds');
    return { expired: count };
  }
}
