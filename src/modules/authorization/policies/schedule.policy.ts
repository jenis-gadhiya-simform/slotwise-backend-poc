import { HttpStatus } from '@nestjs/common';
import { Policy } from '@nestjs/authorization';
import { MemberRole } from '../../../generated/prisma/client.js';
import {
  isStaffSubject,
  ROLE_RANK,
  type StaffSubject,
  type Subject,
} from '../../../shared/context/subject.js';
import { ErrorCode } from '../../../shared/errors/domain-error.js';
import { Allow, type Decision, deny, notVisible } from '../decision.js';

/**
 * A calendar's working hours and time off (F03 `SchedulePolicy.manage`,
 * rule A1 "own calendar"). Owner and Manager read and change any calendar's
 * schedule; a Receptionist reads any and changes only their own; Staff see
 * and change only their own, and another calendar is a 404 to them.
 */
@Policy()
export class SchedulePolicy {
  /** Route ability: any member reaches the route; the calendar decides. */
  manage(subject: Subject | null): boolean {
    return isStaffSubject(subject);
  }

  read(subject: StaffSubject, calendar: { id: string }): Decision {
    if (calendar.id === subject.staffId) return Allow;
    if (ROLE_RANK[subject.role] >= ROLE_RANK[MemberRole.RECEPTIONIST]) {
      return Allow;
    }
    return notVisible('Staff not found');
  }

  change(subject: StaffSubject, calendar: { id: string }): Decision {
    if (calendar.id === subject.staffId) return Allow;
    if (ROLE_RANK[subject.role] >= ROLE_RANK[MemberRole.MANAGER]) return Allow;
    const visible = this.read(subject, calendar);
    if (!visible.allowed) return visible;
    return deny(
      HttpStatus.FORBIDDEN,
      ErrorCode.Forbidden,
      "Only an Owner or Manager can change another member's schedule",
    );
  }
}
