import type { MemberRole } from '../../../generated/prisma/client.js';
import type { StaffSubject } from '../../../shared/context/subject.js';
import { SchedulePolicy } from './schedule.policy.js';

const as = (role: MemberRole, staffId: string | null): StaffSubject => ({
  kind: 'staff',
  userId: `u-${staffId}`,
  tenantId: 't1',
  role,
  staffId,
});

describe('SchedulePolicy', () => {
  const policy = new SchedulePolicy();
  const maya = { id: 's-maya' };

  it('any member reaches the route; customers and anonymous do not', () => {
    expect(policy.manage(as('STAFF', null))).toBe(true);
    expect(policy.manage({ kind: 'customer', accountId: 'c' })).toBe(false);
    expect(policy.manage(null)).toBe(false);
  });

  it('every member reads and changes their own calendar', () => {
    for (const role of ['OWNER', 'MANAGER', 'RECEPTIONIST', 'STAFF'] as const) {
      expect(policy.read(as(role, 's-maya'), maya).allowed).toBe(true);
      expect(policy.change(as(role, 's-maya'), maya).allowed).toBe(true);
    }
  });

  it('Owner and Manager read and change any calendar', () => {
    for (const role of ['OWNER', 'MANAGER'] as const) {
      expect(policy.read(as(role, null), maya).allowed).toBe(true);
      expect(policy.change(as(role, null), maya).allowed).toBe(true);
    }
  });

  it('a Receptionist reads another calendar but may not change it (403)', () => {
    expect(policy.read(as('RECEPTIONIST', 's-desk'), maya).allowed).toBe(true);
    expect(policy.change(as('RECEPTIONIST', 's-desk'), maya)).toMatchObject({
      allowed: false,
      status: 403,
      code: 'FORBIDDEN',
    });
  });

  it("Staff don't learn another calendar exists (404, rule A1)", () => {
    for (const decision of [
      policy.read(as('STAFF', 's-ravi'), maya),
      policy.change(as('STAFF', 's-ravi'), maya),
      policy.change(as('STAFF', null), maya),
    ]) {
      expect(decision).toMatchObject({
        allowed: false,
        status: 404,
        code: 'NOT_FOUND',
      });
    }
  });
});
