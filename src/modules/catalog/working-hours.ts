import { UTCDate } from '@date-fns/utc';
import {
  addMinutes,
  compareAsc,
  eachDayOfInterval,
  getHours,
  getISODay,
  getMinutes,
  isAfter,
  isBefore,
  max,
  min,
  startOfDay,
  subDays,
} from 'date-fns';
import { minutesInDay, minutesInHour } from 'date-fns/constants';
import type { TimeRange } from '../../shared/time/time.js';

/**
 * Weekly working hours (F05), all UTC: a UTC ISO weekday (1 = Mon … 7 = Sun),
 * a UTC start time and a duration. A local shift that crosses UTC midnight
 * (04:00–07:00 IST = Sun 22:30 UTC + 180 min) is one row that runs into the
 * next UTC day; nothing here knows about local time. Calendar maths runs on
 * `UTCDate` (`@date-fns/utc`), so date-fns works in UTC whatever the
 * server's time zone.
 */
export const MINUTES_PER_DAY = minutesInDay;
export const MINUTES_PER_WEEK = 7 * MINUTES_PER_DAY;

/** `HH:MM`, 24 h, UTC. */
export const TIME_OF_DAY_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** One weekly window, with the start as minutes after UTC midnight. */
export interface WeeklyWindow {
  /** UTC ISO weekday, 1 = Monday … 7 = Sunday. */
  weekday: number;
  /** Minutes after 00:00 UTC, 0..1439. */
  startMinute: number;
  /** 1..1440; may run past UTC midnight. */
  durationMin: number;
  /** The window applies from this instant (null = always has). */
  validFrom?: Date | null;
  /** …until this instant, excluded (null = no end). */
  validTo?: Date | null;
}

/** `'03:30'` → `210`. Throws on anything but `HH:MM`. */
export function parseTimeOfDay(value: string): number {
  const match = TIME_OF_DAY_PATTERN.exec(value);
  if (!match) throw new RangeError(`Expected HH:MM, got "${value}"`);
  return Number(match[1]) * minutesInHour + Number(match[2]);
}

/** `210` → `'03:30'`. */
export function formatTimeOfDay(minutes: number): string {
  const h = Math.floor(minutes / minutesInHour);
  const m = minutes % minutesInHour;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** Minutes after UTC midnight → the `Date` Prisma writes to a `time` column. */
export function timeOfDayToDate(minutes: number): Date {
  return new Date(addMinutes(new UTCDate(0), minutes).getTime());
}

/** A `time` column as Prisma reads it (`1970-01-01T03:30:00Z`) → minutes. */
export function dateToTimeOfDay(value: Date): number {
  const utc = new UTCDate(value);
  return getHours(utc) * minutesInHour + getMinutes(utc);
}

/** UTC ISO weekday of an instant: 1 = Monday … 7 = Sunday. */
export function utcIsoWeekday(instant: Date): number {
  return getISODay(new UTCDate(instant));
}

/** Start of the window in minutes of the UTC week (Monday 00:00 = 0). */
function weekMinute(window: WeeklyWindow): number {
  return (window.weekday - 1) * MINUTES_PER_DAY + window.startMinute;
}

function validityOverlaps(a: WeeklyWindow, b: WeeklyWindow): boolean {
  const aFrom = a.validFrom?.getTime() ?? -Infinity;
  const aTo = a.validTo?.getTime() ?? Infinity;
  const bFrom = b.validFrom?.getTime() ?? -Infinity;
  const bTo = b.validTo?.getTime() ?? Infinity;
  return aFrom < bTo && bFrom < aTo;
}

/**
 * Whether two windows share a minute of the week: `[weekday·1440 + start,
 * + durationMin)`, wrapping from Sunday into Monday. Windows whose validity
 * periods don't meet never overlap (e.g. summer and winter hours).
 */
export function windowsOverlap(a: WeeklyWindow, b: WeeklyWindow): boolean {
  if (!validityOverlaps(a, b)) return false;
  const aStart = weekMinute(a);
  const bStart = weekMinute(b);
  const bAfterA =
    (((bStart - aStart) % MINUTES_PER_WEEK) + MINUTES_PER_WEEK) %
    MINUTES_PER_WEEK;
  const aAfterB = (MINUTES_PER_WEEK - bAfterA) % MINUTES_PER_WEEK;
  return bAfterA < a.durationMin || aAfterB < b.durationMin;
}

/** The first pair of overlapping windows (indexes into `windows`), if any. */
export function findOverlap(
  windows: readonly WeeklyWindow[],
): [number, number] | null {
  for (let i = 0; i < windows.length; i++) {
    for (let j = i + 1; j < windows.length; j++) {
      if (windowsOverlap(windows[i], windows[j])) return [i, j];
    }
  }
  return null;
}

/**
 * Expands weekly windows into the UTC ranges they cover inside `range`,
 * sorted and with touching or overlapping ranges merged. A window that
 * starts on the UTC day before `range` and runs into it is included, and a
 * window that runs past UTC midnight gives one continuous range. Each
 * occurrence is clipped to the window's validity and to `range`.
 */
export function expandWorkingHours(
  windows: readonly WeeklyWindow[],
  range: TimeRange,
): TimeRange[] {
  if (!isBefore(range.start, range.end)) return [];

  // From the UTC day before the window, for rows that run into it.
  const days = eachDayOfInterval({
    start: subDays(startOfDay(new UTCDate(range.start)), 1),
    end: new UTCDate(range.end),
  });
  const ranges: TimeRange[] = [];
  for (const day of days) {
    const weekday = getISODay(day);
    for (const window of windows) {
      if (window.weekday !== weekday) continue;
      const occurrenceStart = addMinutes(day, window.startMinute);
      const occurrenceEnd = addMinutes(occurrenceStart, window.durationMin);
      const start = max([
        occurrenceStart,
        range.start,
        window.validFrom ?? range.start,
      ]);
      const end = min([occurrenceEnd, range.end, window.validTo ?? range.end]);
      if (isBefore(start, end)) ranges.push({ start, end });
    }
  }

  ranges.sort((a, b) => compareAsc(a.start, b.start));
  const merged: TimeRange[] = [];
  for (const next of ranges) {
    const last = merged.at(-1);
    if (last && !isAfter(next.start, last.end)) {
      last.end = max([last.end, next.end]);
    } else {
      merged.push({ ...next });
    }
  }
  return merged.map(({ start, end }) => ({
    start: new Date(start.getTime()),
    end: new Date(end.getTime()),
  }));
}
