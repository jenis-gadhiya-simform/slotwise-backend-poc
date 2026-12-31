import { UTCDate } from '@date-fns/utc';
import {
  addDays,
  addMinutes,
  compareAsc,
  eachDayOfInterval,
  getISODay,
  isAfter,
  isBefore,
  max,
  min,
  startOfDay,
  subDays,
} from 'date-fns';
import { BookingStatus } from '../../generated/prisma/client.js';
import type { TimeRange } from '../../shared/time/time.js';
import type { WeeklyWindow } from '../catalog/working-hours.js';
import type { Slot } from './availability.types.js';

/**
 * Pure-TypeScript reference for availability search (F06). Production runs
 * the same rules in one PostgreSQL query (`AvailabilityRepository`); the
 * property test compares the two on random schedules. Keep both in step:
 *
 * 1. `need` = service duration + buffer. A slot start `s` must lie in
 *    `[earliest, latest)`: earliest = max(from, now + notice), latest =
 *    min(to, now + horizon).
 * 2. Working hours are expanded for the UTC days from the day before
 *    `earliest` (rows that run past midnight) up to `latest + need`, clipped
 *    to each row's validity; occurrences that don't meet `[earliest, latest
 *    + need)` are dropped; the rest are merged (touching ranges join).
 * 3. Busy = holidays + the calendar's time off + its bookings that occupy
 *    time (CONFIRMED, or HELD with an unexpired hold). Booking `endAt`
 *    already includes the buffer. Free = work − busy.
 * 4. Candidates step by `slotStepMin` from the start of each merged
 *    working-hours range while `s + need` fits in it; a candidate is a slot
 *    when `[s, s + need)` lies inside free time.
 * 5. Sorted by start, then staff id.
 */
export interface ReferenceBooking {
  id?: string;
  staffId: string;
  startAt: Date;
  endAt: Date;
  status: BookingStatus;
  holdExpiresAt: Date | null;
}

export interface ReferenceInput {
  from: Date;
  to: Date;
  now: Date;
  slotStepMin: number;
  minNoticeMin: number;
  maxHorizonDays: number;
  service: { durationMin: number; bufferAfterMin: number };
  /** Calendars that may take the booking (active, offer the service). */
  staff: { id: string; workingHours: WeeklyWindow[]; timeOff: TimeRange[] }[];
  holidays: TimeRange[];
  bookings: ReferenceBooking[];
  /** Same as `AvailabilityQuery.ignoreBookingId`. */
  ignoreBookingId?: string;
}

export function referenceAvailability(input: ReferenceInput): Slot[] {
  const need = input.service.durationMin + input.service.bufferAfterMin;
  const earliest = max([input.from, addMinutes(input.now, input.minNoticeMin)]);
  const latest = min([input.to, addDays(input.now, input.maxHorizonDays)]);
  if (!isBefore(earliest, latest)) return [];
  const window: TimeRange = { start: earliest, end: addMinutes(latest, need) };

  const slots: Slot[] = [];
  for (const staff of input.staff) {
    const work = mergeRanges(occurrences(staff.workingHours, window));
    const busy = [
      ...input.holidays,
      ...staff.timeOff,
      ...input.bookings
        .filter(
          (b) =>
            b.staffId === staff.id &&
            (input.ignoreBookingId === undefined ||
              b.id !== input.ignoreBookingId) &&
            occupiesTime(b, input.now),
        )
        .map((b) => ({ start: b.startAt, end: b.endAt })),
    ].filter((r) => overlaps(r, window));
    const free = subtractRanges(work, mergeRanges(busy));

    for (const range of work) {
      for (
        let start = range.start;
        !isAfter(addMinutes(start, need), range.end);
        start = addMinutes(start, input.slotStepMin)
      ) {
        if (isBefore(start, earliest) || !isBefore(start, latest)) continue;
        const end = addMinutes(start, need);
        if (free.some((f) => !isBefore(start, f.start) && !isAfter(end, f.end)))
          slots.push({
            startsAt: new Date(start.getTime()),
            staffId: staff.id,
          });
      }
    }
  }
  return slots.sort(
    (a, b) =>
      compareAsc(a.startsAt, b.startsAt) ||
      (a.staffId < b.staffId ? -1 : a.staffId > b.staffId ? 1 : 0),
  );
}

/** CONFIRMED, or HELD with a hold that hasn't run out at `now`. */
export function occupiesTime(
  booking: Pick<ReferenceBooking, 'status' | 'holdExpiresAt'>,
  now: Date,
): boolean {
  if (booking.status === BookingStatus.CONFIRMED) return true;
  return (
    booking.status === BookingStatus.HELD &&
    booking.holdExpiresAt !== null &&
    isAfter(booking.holdExpiresAt, now)
  );
}

/** Occurrences of the windows on the UTC days around `window`, unmerged. */
function occurrences(
  windows: readonly WeeklyWindow[],
  window: TimeRange,
): TimeRange[] {
  const days = eachDayOfInterval({
    start: subDays(startOfDay(new UTCDate(window.start)), 1),
    end: new UTCDate(window.end),
  });
  const ranges: TimeRange[] = [];
  for (const day of days) {
    const weekday = getISODay(day);
    for (const w of windows) {
      if (w.weekday !== weekday) continue;
      const occurrenceStart = addMinutes(day, w.startMinute);
      const start = w.validFrom
        ? max([occurrenceStart, w.validFrom])
        : occurrenceStart;
      const occurrenceEnd = addMinutes(occurrenceStart, w.durationMin);
      const end = w.validTo ? min([occurrenceEnd, w.validTo]) : occurrenceEnd;
      const range = { start, end };
      if (isBefore(start, end) && overlaps(range, window)) ranges.push(range);
    }
  }
  return ranges;
}

/** Half-open `[start, end)` ranges share an instant (touching ones don't). */
function overlaps(a: TimeRange, b: TimeRange): boolean {
  return isBefore(a.start, b.end) && isBefore(b.start, a.end);
}

/** Sorted, with overlapping or touching ranges joined (like `range_agg`). */
function mergeRanges(ranges: readonly TimeRange[]): TimeRange[] {
  const sorted = [...ranges].sort((a, b) => compareAsc(a.start, b.start));
  const merged: TimeRange[] = [];
  for (const next of sorted) {
    const last = merged.at(-1);
    if (last && !isAfter(next.start, last.end)) {
      last.end = max([last.end, next.end]);
    } else {
      merged.push({ start: next.start, end: next.end });
    }
  }
  return merged;
}

/** `a − b` for sorted, merged range lists (like multirange `-`). */
function subtractRanges(
  a: readonly TimeRange[],
  b: readonly TimeRange[],
): TimeRange[] {
  const result: TimeRange[] = [];
  for (const range of a) {
    let pieces: TimeRange[] = [range];
    for (const cut of b) {
      pieces = pieces.flatMap((p) => {
        if (!overlaps(p, cut)) return [p];
        const out: TimeRange[] = [];
        if (isBefore(p.start, cut.start))
          out.push({ start: p.start, end: cut.start });
        if (isAfter(p.end, cut.end)) out.push({ start: cut.end, end: p.end });
        return out;
      });
    }
    result.push(...pieces);
  }
  return result;
}
