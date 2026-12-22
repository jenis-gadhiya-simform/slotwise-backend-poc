import {
  dateToTimeOfDay,
  expandWorkingHours,
  findOverlap,
  formatTimeOfDay,
  parseTimeOfDay,
  timeOfDayToDate,
  type WeeklyWindow,
  windowsOverlap,
} from './working-hours.js';

const utc = (iso: string) => new Date(iso);
const iso = (ranges: { start: Date; end: Date }[]) =>
  ranges.map((r) => [r.start.toISOString(), r.end.toISOString()]);

// 2026-11-30 is a Monday; 2026-11-29 a Sunday.
const MON = 1;
const SUN = 7;

describe('time of day', () => {
  it('parses and formats HH:MM', () => {
    expect(parseTimeOfDay('03:30')).toBe(210);
    expect(parseTimeOfDay('00:00')).toBe(0);
    expect(parseTimeOfDay('23:59')).toBe(1439);
    expect(formatTimeOfDay(210)).toBe('03:30');
    expect(formatTimeOfDay(0)).toBe('00:00');
  });

  it.each(['24:00', '3:30', '03:30:00', '03:60', ''])('refuses %j', (v) => {
    expect(() => parseTimeOfDay(v)).toThrow(RangeError);
  });

  it('round-trips through the Date Prisma uses for a time column', () => {
    const date = timeOfDayToDate(210);
    expect(date.toISOString()).toBe('1970-01-01T03:30:00.000Z');
    expect(dateToTimeOfDay(date)).toBe(210);
  });
});

describe('windowsOverlap / findOverlap', () => {
  const w = (
    weekday: number,
    start: string,
    durationMin: number,
    validity: Partial<WeeklyWindow> = {},
  ): WeeklyWindow => ({
    weekday,
    startMinute: parseTimeOfDay(start),
    durationMin,
    ...validity,
  });

  it('same day: overlapping vs touching', () => {
    expect(windowsOverlap(w(MON, '03:30', 240), w(MON, '07:00', 60))).toBe(
      true,
    );
    expect(windowsOverlap(w(MON, '03:30', 240), w(MON, '07:30', 60))).toBe(
      false,
    );
  });

  it('a window past UTC midnight overlaps the next day', () => {
    // Mon 22:30 + 180 min runs to Tue 01:30.
    expect(windowsOverlap(w(MON, '22:30', 180), w(2, '01:00', 60))).toBe(true);
    expect(windowsOverlap(w(MON, '22:30', 180), w(2, '01:30', 60))).toBe(false);
  });

  it('wraps at the end of the week: Sunday into Monday', () => {
    expect(windowsOverlap(w(SUN, '22:30', 180), w(MON, '00:30', 30))).toBe(
      true,
    );
    expect(windowsOverlap(w(MON, '00:30', 30), w(SUN, '22:30', 180))).toBe(
      true,
    );
    expect(windowsOverlap(w(SUN, '22:30', 180), w(MON, '01:30', 30))).toBe(
      false,
    );
  });

  it('a full-day window overlaps anything that day', () => {
    expect(windowsOverlap(w(3, '00:00', 1440), w(3, '23:59', 1))).toBe(true);
  });

  it('windows with disjoint validity periods do not overlap', () => {
    const summer = w(MON, '03:30', 480, {
      validFrom: utc('2026-04-01T00:00:00Z'),
      validTo: utc('2026-10-01T00:00:00Z'),
    });
    const winter = w(MON, '04:30', 420, {
      validFrom: utc('2026-10-01T00:00:00Z'),
    });
    expect(windowsOverlap(summer, winter)).toBe(false);
    expect(windowsOverlap(summer, w(MON, '04:30', 420))).toBe(true);
  });

  it('findOverlap names the first clashing pair', () => {
    expect(
      findOverlap([
        w(MON, '03:30', 240),
        w(2, '03:30', 240),
        w(MON, '05:00', 60),
      ]),
    ).toEqual([0, 2]);
    expect(findOverlap([w(MON, '03:30', 240), w(2, '03:30', 240)])).toBeNull();
    expect(findOverlap([])).toBeNull();
  });
});

describe('expandWorkingHours', () => {
  it('expands a plain row on each matching UTC day of the window', () => {
    const ranges = expandWorkingHours(
      [{ weekday: MON, startMinute: 210, durationMin: 480 }],
      { start: utc('2026-11-30T00:00:00Z'), end: utc('2026-12-14T00:00:00Z') },
    );
    expect(iso(ranges)).toEqual([
      ['2026-11-30T03:30:00.000Z', '2026-11-30T11:30:00.000Z'],
      ['2026-12-07T03:30:00.000Z', '2026-12-07T11:30:00.000Z'],
    ]);
  });

  it('a row past UTC midnight is one continuous range across two UTC days', () => {
    // 04:00–07:00 IST on Monday = Sunday 22:30 UTC + 180 min.
    const ranges = expandWorkingHours(
      [
        {
          weekday: SUN,
          startMinute: parseTimeOfDay('22:30'),
          durationMin: 180,
        },
      ],
      { start: utc('2026-11-29T00:00:00Z'), end: utc('2026-12-01T00:00:00Z') },
    );
    expect(iso(ranges)).toEqual([
      ['2026-11-29T22:30:00.000Z', '2026-11-30T01:30:00.000Z'],
    ]);
  });

  it('includes a row that starts the UTC day before the window (Sunday → Monday wrap)', () => {
    const ranges = expandWorkingHours(
      [
        {
          weekday: SUN,
          startMinute: parseTimeOfDay('22:30'),
          durationMin: 180,
        },
      ],
      { start: utc('2026-11-30T00:00:00Z'), end: utc('2026-12-01T00:00:00Z') },
    );
    expect(iso(ranges)).toEqual([
      ['2026-11-30T00:00:00.000Z', '2026-11-30T01:30:00.000Z'],
    ]);
  });

  it('clips to a window that starts mid-day and to validity', () => {
    const ranges = expandWorkingHours(
      [
        {
          weekday: MON,
          startMinute: 210,
          durationMin: 480,
          validFrom: utc('2026-11-30T05:00:00Z'),
          validTo: utc('2026-12-07T00:00:00Z'),
        },
      ],
      { start: utc('2026-11-30T04:00:00Z'), end: utc('2026-12-14T00:00:00Z') },
    );
    expect(iso(ranges)).toEqual([
      ['2026-11-30T05:00:00.000Z', '2026-11-30T11:30:00.000Z'],
    ]);
  });

  it('merges touching rows and sorts by start', () => {
    const ranges = expandWorkingHours(
      [
        { weekday: 2, startMinute: 0, durationMin: 120 },
        {
          weekday: MON,
          startMinute: parseTimeOfDay('22:00'),
          durationMin: 120,
        },
        { weekday: MON, startMinute: 210, durationMin: 60 },
      ],
      { start: utc('2026-11-30T00:00:00Z'), end: utc('2026-12-02T00:00:00Z') },
    );
    expect(iso(ranges)).toEqual([
      ['2026-11-30T03:30:00.000Z', '2026-11-30T04:30:00.000Z'],
      ['2026-11-30T22:00:00.000Z', '2026-12-01T02:00:00.000Z'],
    ]);
  });

  it('a 24 h row on every day gives one range for the whole window', () => {
    const allWeek = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
      weekday,
      startMinute: 0,
      durationMin: 1440,
    }));
    const ranges = expandWorkingHours(allWeek, {
      start: utc('2026-11-30T10:00:00Z'),
      end: utc('2026-12-03T10:00:00Z'),
    });
    expect(iso(ranges)).toEqual([
      ['2026-11-30T10:00:00.000Z', '2026-12-03T10:00:00.000Z'],
    ]);
  });

  it('an empty or inverted window gives nothing', () => {
    const rows = [{ weekday: MON, startMinute: 0, durationMin: 60 }];
    const t = utc('2026-11-30T00:00:00Z');
    expect(expandWorkingHours(rows, { start: t, end: t })).toEqual([]);
  });
});
