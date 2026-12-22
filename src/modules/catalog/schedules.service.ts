import { HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { TenantPrismaService } from '../../shared/database/tenant-prisma.service.js';
import type { TenantTx } from '../../shared/database/tenant-prisma.service.js';
import { DomainError, ErrorCode } from '../../shared/errors/domain-error.js';
import { AuditService } from '../audit/audit.service.js';
import { requireStaffSubject } from '../authorization/current-subject.js';
import { enforce } from '../authorization/decision.js';
import { SchedulePolicy } from '../authorization/policies/schedule.policy.js';
import type { StaffSubject } from '../../shared/context/subject.js';
import { StaffRepository } from '../tenancy/repositories/staff.repository.js';
import {
  assertTimeRange,
  auditChanges,
  auditSnapshot,
} from './catalog.rules.js';
import {
  type CreateTimeOffDto,
  MAX_TIME_OFF_DAYS,
  type RangeQuery,
  type ReplaceWorkingHoursDto,
  type UpdateTimeOffDto,
} from './catalog.schemas.js';
import {
  type TimeOffRow,
  TimeOffRepository,
} from './repositories/time-off.repository.js';
import {
  type WorkingHoursRow,
  WorkingHoursRepository,
} from './repositories/working-hours.repository.js';
import {
  dateToTimeOfDay,
  findOverlap,
  formatTimeOfDay,
  parseTimeOfDay,
  timeOfDayToDate,
} from './working-hours.js';

/** A working-hours row as the API returns it: UTC weekday, `HH:MM` UTC. */
export interface WorkingHoursView {
  id: string;
  weekday: number;
  startTime: string;
  durationMin: number;
  validFrom: Date | null;
  validTo: Date | null;
}

export type TimeOffView = TimeOffRow;

function toWorkingHoursView(row: WorkingHoursRow): WorkingHoursView {
  return {
    id: row.id,
    weekday: row.weekday,
    startTime: formatTimeOfDay(dateToTimeOfDay(row.startTime)),
    durationMin: row.durationMin,
    validFrom: row.validFrom,
    validTo: row.validTo,
  };
}

/** The audit form of a week: rows without ids, in a stable order. */
function weekForAudit(rows: WorkingHoursView[]) {
  return rows.map((row) =>
    auditSnapshot(row, [
      'weekday',
      'startTime',
      'durationMin',
      'validFrom',
      'validTo',
    ]),
  );
}

const TIME_OFF_FIELDS = ['startsAt', 'endsAt', 'reason'] as const;

/**
 * A calendar's working hours and time off (F05). Who may read or change
 * which calendar is `SchedulePolicy` (rule A1): the calendar is loaded
 * tenant-scoped first, so a foreign id is a 404.
 */
@Injectable()
export class SchedulesService {
  constructor(
    private readonly tenantPrisma: TenantPrismaService,
    private readonly staff: StaffRepository,
    private readonly workingHours: WorkingHoursRepository,
    private readonly timeOff: TimeOffRepository,
    private readonly audit: AuditService,
    private readonly policy: SchedulePolicy,
  ) {}

  /** Loads the calendar and applies the policy rule; 404 when missing or not visible. */
  private async loadCalendar(
    actor: StaffSubject,
    staffId: string,
    access: 'read' | 'change',
    tx: TenantTx,
  ): Promise<void> {
    // The policy runs before existence is revealed, so a Staff member gets
    // the same 404 for a calendar that exists and one that doesn't.
    enforce(this.policy[access](actor, { id: staffId }));
    const exists =
      access === 'change'
        ? await this.staff.lockById(actor.tenantId, staffId, tx)
        : (await this.staff.findById(actor.tenantId, staffId, tx)) !== null;
    if (!exists) throw new NotFoundException('Staff not found');
  }

  // --------------------------------------------------------------------------
  // Working hours
  // --------------------------------------------------------------------------

  async getWorkingHours(staffId: string): Promise<WorkingHoursView[]> {
    const actor = requireStaffSubject();
    return this.tenantPrisma.run(actor.tenantId, async (tx) => {
      await this.loadCalendar(actor, staffId, 'read', tx);
      const rows = await this.workingHours.listForStaff(
        actor.tenantId,
        staffId,
        tx,
      );
      return rows.map(toWorkingHoursView);
    });
  }

  /**
   * Replaces the whole week atomically. Rows must not share a minute of the
   * week once expanded (wrapping Sunday → Monday; rows whose validity
   * periods don't meet never clash): 422 `WORKING_HOURS_OVERLAP`.
   */
  async replaceWorkingHours(
    staffId: string,
    dto: ReplaceWorkingHoursDto,
  ): Promise<WorkingHoursView[]> {
    const actor = requireStaffSubject();
    const windows = dto.items.map((row) => ({
      weekday: row.weekday,
      startMinute: parseTimeOfDay(row.startTime),
      durationMin: row.durationMin,
      validFrom: row.validFrom ?? null,
      validTo: row.validTo ?? null,
    }));
    const clash = findOverlap(windows);
    if (clash) {
      const [a, b] = clash;
      throw new DomainError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.WorkingHoursOverlap,
        `items[${a}] and items[${b}] overlap`,
      );
    }

    return this.tenantPrisma.run(actor.tenantId, async (tx) => {
      await this.loadCalendar(actor, staffId, 'change', tx);
      const before = (
        await this.workingHours.listForStaff(actor.tenantId, staffId, tx)
      ).map(toWorkingHoursView);

      await this.workingHours.replaceForStaff(
        actor.tenantId,
        staffId,
        windows.map((w) => ({
          weekday: w.weekday,
          startTime: timeOfDayToDate(w.startMinute),
          durationMin: w.durationMin,
          validFrom: w.validFrom,
          validTo: w.validTo,
        })),
        tx,
      );
      const after = (
        await this.workingHours.listForStaff(actor.tenantId, staffId, tx)
      ).map(toWorkingHoursView);

      const beforeAudit = weekForAudit(before);
      const afterAudit = weekForAudit(after);
      if (JSON.stringify(beforeAudit) !== JSON.stringify(afterAudit)) {
        await this.audit.record(tx, {
          tenantId: actor.tenantId,
          action: 'staff.working_hours_replaced',
          entityType: 'staff',
          entityId: staffId,
          before: { items: beforeAudit },
          after: { items: afterAudit },
        });
      }
      // F16: bump this calendar's availability cache version.
      return after;
    });
  }

  // --------------------------------------------------------------------------
  // Time off
  // --------------------------------------------------------------------------

  async listTimeOff(
    staffId: string,
    query: RangeQuery,
  ): Promise<TimeOffView[]> {
    const actor = requireStaffSubject();
    return this.tenantPrisma.run(actor.tenantId, async (tx) => {
      await this.loadCalendar(actor, staffId, 'read', tx);
      return this.timeOff.list(actor.tenantId, staffId, query, tx);
    });
  }

  async createTimeOff(
    staffId: string,
    dto: CreateTimeOffDto,
  ): Promise<TimeOffView> {
    const actor = requireStaffSubject();
    assertTimeRange(dto, MAX_TIME_OFF_DAYS);
    return this.tenantPrisma.run(actor.tenantId, async (tx) => {
      await this.loadCalendar(actor, staffId, 'change', tx);
      // F07: overlapping CONFIRMED bookings → 409 CONFLICTS_WITH_BOOKINGS
      // unless ?force=true by Owner/Manager (bookings flagged, not cancelled).
      const created = await this.timeOff.create(
        actor.tenantId,
        staffId,
        {
          startsAt: dto.startsAt,
          endsAt: dto.endsAt,
          reason: dto.reason ?? null,
        },
        tx,
      );
      await this.audit.record(tx, {
        tenantId: actor.tenantId,
        action: 'time_off.created',
        entityType: 'time_off',
        entityId: created.id,
        after: auditSnapshot(created, ['staffId', ...TIME_OFF_FIELDS]),
      });
      // F16: invalidate this calendar's cached days in the range.
      return created;
    });
  }

  async updateTimeOff(
    staffId: string,
    id: string,
    dto: UpdateTimeOffDto,
  ): Promise<TimeOffView> {
    const actor = requireStaffSubject();
    return this.tenantPrisma.run(actor.tenantId, async (tx) => {
      await this.loadCalendar(actor, staffId, 'change', tx);
      const current = await this.timeOff.findById(
        actor.tenantId,
        staffId,
        id,
        tx,
      );
      if (!current) throw new NotFoundException('Time off not found');
      assertTimeRange({ ...current, ...dto }, MAX_TIME_OFF_DAYS);
      // F07: same booking-conflict check as create, for the new range.

      const updated = await this.timeOff.update(actor.tenantId, id, dto, tx);
      const changes = auditChanges(current, updated, TIME_OFF_FIELDS);
      if (Object.keys(changes.after).length > 0) {
        await this.audit.record(tx, {
          tenantId: actor.tenantId,
          action: 'time_off.updated',
          entityType: 'time_off',
          entityId: id,
          ...changes,
        });
      }
      // F16: invalidate this calendar's cached days in both ranges.
      return updated;
    });
  }

  async deleteTimeOff(staffId: string, id: string): Promise<void> {
    const actor = requireStaffSubject();
    await this.tenantPrisma.run(actor.tenantId, async (tx) => {
      await this.loadCalendar(actor, staffId, 'change', tx);
      const current = await this.timeOff.findById(
        actor.tenantId,
        staffId,
        id,
        tx,
      );
      if (!current) throw new NotFoundException('Time off not found');
      await this.timeOff.delete(actor.tenantId, id, tx);
      await this.audit.record(tx, {
        tenantId: actor.tenantId,
        action: 'time_off.deleted',
        entityType: 'time_off',
        entityId: id,
        before: auditSnapshot(current, ['staffId', ...TIME_OFF_FIELDS]),
      });
      // F16: invalidate this calendar's cached days in the range.
    });
  }
}
