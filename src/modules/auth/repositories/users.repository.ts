import { Injectable } from '@nestjs/common';
import { type Prisma, UserStatus } from '../../../generated/prisma/client.js';
import { PrismaService } from '../../../shared/database/prisma.service.js';
import type { StaffPrincipal } from '../auth.types.js';
import { AccountKind } from '../../../shared/context/request-context.js';

type Db = PrismaService | Prisma.TransactionClient;

const principalSelect = {
  id: true,
  email: true,
  name: true,
  isPlatformAdmin: true,
} as const;

function toPrincipal(row: {
  id: string;
  email: string;
  name: string;
  isPlatformAdmin: boolean;
}): StaffPrincipal {
  return { kind: AccountKind.STAFF, ...row };
}

/** Staff-side `User` rows. The password hash leaves this class only for verification. */
@Injectable()
export class UsersRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** For sign-in: the user, its status and hash, or null. */
  async findCredentials(email: string) {
    const row = await this.prisma.user.findUnique({
      where: { email },
      select: { ...principalSelect, status: true, passwordHash: true },
    });
    if (!row) return null;
    const { status, passwordHash, ...principal } = row;
    return { user: toPrincipal(principal), status, passwordHash };
  }

  /** The signed-in user, or null when it no longer exists or isn't ACTIVE. */
  async findActivePrincipal(id: string): Promise<StaffPrincipal | null> {
    const row = await this.prisma.user.findFirst({
      where: { id, status: UserStatus.ACTIVE },
      select: principalSelect,
    });
    return row && toPrincipal(row);
  }

  async findActiveByEmail(email: string) {
    return this.prisma.user.findFirst({
      where: { email, status: UserStatus.ACTIVE },
      select: { id: true, name: true, email: true },
    });
  }

  async findProfile(id: string, db: Db = this.prisma) {
    return db.user.findUnique({
      where: { id },
      select: { id: true, email: true, name: true, status: true },
    });
  }

  /** Completes account setup: sets the password and activates the user. */
  async activate(
    id: string,
    passwordHash: string,
    now: Date,
    db: Db = this.prisma,
  ): Promise<StaffPrincipal> {
    const row = await db.user.update({
      where: { id },
      data: { passwordHash, status: UserStatus.ACTIVE, emailVerifiedAt: now },
      select: principalSelect,
    });
    return toPrincipal(row);
  }

  async updatePasswordHash(
    id: string,
    passwordHash: string,
    db: Db = this.prisma,
  ) {
    await db.user.update({
      where: { id },
      data: { passwordHash },
      select: { id: true },
    });
  }
}
