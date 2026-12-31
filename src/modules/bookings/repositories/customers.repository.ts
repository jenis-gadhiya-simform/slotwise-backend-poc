import { Injectable } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client.js';

type Tx = Prisma.TransactionClient;

const customerSelect = {
  id: true,
  customerAccountId: true,
  name: true,
  email: true,
  phoneE164: true,
} as const satisfies Prisma.CustomerSelect;

export type CustomerRow = Prisma.CustomerGetPayload<{
  select: typeof customerSelect;
}>;

/**
 * A business's customers (F07; search and history come with F08). Tenant
 * table: run inside `TenantPrismaService.run()`.
 */
@Injectable()
export class CustomersRepository {
  findById(tenantId: string, id: string, tx: Tx): Promise<CustomerRow | null> {
    return tx.customer.findFirst({
      where: { id, tenantId },
      select: customerSelect,
    });
  }

  /**
   * The business's row for a signed-in customer: created on their first
   * booking, name and phone refreshed on later ones. One row per
   * (tenant, account), by a unique index (`INSERT … ON CONFLICT`).
   */
  upsertForAccount(
    tenantId: string,
    account: { id: string; email: string },
    details: { name: string; phone?: string },
    tx: Tx,
  ): Promise<CustomerRow> {
    return tx.customer.upsert({
      where: {
        tenantId_customerAccountId: { tenantId, customerAccountId: account.id },
      },
      create: {
        tenantId,
        customerAccountId: account.id,
        name: details.name,
        email: account.email,
        phoneE164: details.phone ?? null,
      },
      update: {
        name: details.name,
        email: account.email,
        ...(details.phone && { phoneE164: details.phone }),
      },
      select: customerSelect,
    });
  }

  /** A walk-in: the existing customer with this email, else this phone, else a new row. */
  async findOrCreateWalkIn(
    tenantId: string,
    details: { name: string; email?: string; phone?: string },
    tx: Tx,
  ): Promise<CustomerRow> {
    for (const where of [
      details.email && { email: details.email },
      details.phone && { phoneE164: details.phone },
    ]) {
      if (!where) continue;
      const found = await tx.customer.findFirst({
        where: { tenantId, ...where },
        orderBy: { createdAt: 'asc' },
        select: customerSelect,
      });
      if (found) return found;
    }
    return tx.customer.create({
      data: {
        tenantId,
        name: details.name,
        email: details.email ?? null,
        phoneE164: details.phone ?? null,
      },
      select: customerSelect,
    });
  }
}
