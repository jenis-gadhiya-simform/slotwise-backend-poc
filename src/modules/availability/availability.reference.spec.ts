import { BookingStatus } from '../../generated/prisma/client.js';
import type { WeeklyWindow } from '../catalog/working-hours.js';
import {
  type ReferenceInput,
  referenceAvailability,
} from './availability.reference.js';

// 2026-12-07 is a Monday (UTC ISO weekday 1); 2026-12-06 a Sunday (7).
const t = (iso: string) => new Date(iso);
const MAYA = '01937a1e-0000-7000-8000-00000000000a';
const RAVI = '01937a1e-0000-7000-8000-00000000000b';

const monday0330For2h: WeeklyWindow = {
  weekday: 1,
  startMinute: 210,
  durationMin: 120,
};

function input(overrides: Partial<ReferenceInput> = {}): ReferenceInput {
  return {
    from: t('2026-12-07T00:00:00Z'),
    to: t('2026-12-08T00:00:00Z'),
    now: t('2026-12-01T00:00:00Z'),
    slotStepMin: 15,
    minNoticeMin: 0,
    maxHorizonDays: 90,
    service: { durationMin: 45, bufferAfterMin: 0 },
    staff: [{ id: MAYA, workingHours: [monday0330For2h], timeOff: [] }],
    holidays: [],
    bookings: [],
    ...overrides,
  };
}

const starts = (i: ReferenceInput) =>
  referenceAvailability(i).map((s) => s.startsAt.toISOString().slice(11, 16));

describe('referenceAvailability', () => {
  it('steps from the start of the working window while the service fits', () => {
    expect(starts(input())).toEqual([
      '03:30',
      '03:45',
      '04:00',
      '04:15',
      '04:30',
      '04:45',
    ]);
  });

  it('needs room for the buffer after the service', () => {
    const slots = starts(
      input({ service: { durationMin: 45, bufferAfterMin: 10 } }),
    );
    expect(slots.at(-1)).toBe('04:30');
  });

  it('a window past UTC midnight gives continuous slots across the date change', () => {
    const sundayNight: WeeklyWindow = {
      weekday: 7,
      startMinute: 22 * 60 + 30,
      durationMin: 180,
    };
    const base = input({
      from: t('2026-12-06T18:30:00Z'),
      to: t('2026-12-07T18:30:00Z'),
      slotStepMin: 30,
      service: { durationMin: 60, bufferAfterMin: 0 },
      staff: [{ id: MAYA, workingHours: [sundayNight], timeOff: [] }],
    });
    expect(
      referenceAvailability(base).map((s) => s.startsAt.toISOString()),
    ).toEqual([
      '2026-12-06T22:30:00.000Z',
      '2026-12-06T23:00:00.000Z',
      '2026-12-06T23:30:00.000Z',
      '2026-12-07T00:00:00.000Z',
      '2026-12-07T00:30:00.000Z',
    ]);

    // Starting the search on Monday still finds the row from Sunday, on its grid.
    expect(starts({ ...base, from: t('2026-12-07T00:10:00Z') })).toEqual([
      '00:30',
    ]);
  });

  it('an 18:30Z-bounded holiday removes exactly the local day inside it', () => {
    const slots = referenceAvailability(
      input({
        from: t('2026-12-07T00:00:00Z'),
        to: t('2026-12-09T00:00:00Z'),
        slotStepMin: 30,
        service: { durationMin: 60, bufferAfterMin: 0 },
        staff: [
          {
            id: MAYA,
            workingHours: [
              { weekday: 1, startMinute: 16 * 60, durationMin: 240 },
              { weekday: 2, startMinute: 3 * 60 + 30, durationMin: 120 },
            ],
            timeOff: [],
          },
        ],
        holidays: [
          { start: t('2026-12-07T18:30:00Z'), end: t('2026-12-08T18:30:00Z') },
        ],
      }),
    );
    expect(slots.map((s) => s.startsAt.toISOString())).toEqual([
      '2026-12-07T16:00:00.000Z',
      '2026-12-07T16:30:00.000Z',
      '2026-12-07T17:00:00.000Z',
      '2026-12-07T17:30:00.000Z',
    ]);
  });

  it('confirmed bookings, live holds and time off block; expired holds and cancellations do not', () => {
    const now = t('2026-12-07T01:00:00Z');
    const booking = (
      start: string,
      end: string,
      status: BookingStatus,
      holdExpiresAt: Date | null = null,
    ) => ({
      staffId: MAYA,
      startAt: t(`2026-12-07T${start}:00Z`),
      endAt: t(`2026-12-07T${end}:00Z`),
      status,
      holdExpiresAt,
    });
    const slots = starts(
      input({
        now,
        staff: [
          {
            id: MAYA,
            workingHours: [{ weekday: 1, startMinute: 0, durationMin: 600 }],
            timeOff: [
              {
                start: t('2026-12-07T08:00:00Z'),
                end: t('2026-12-07T10:00:00Z'),
              },
            ],
          },
        ],
        bookings: [
          booking('02:00', '02:45', BookingStatus.CONFIRMED),
          booking(
            '04:00',
            '04:45',
            BookingStatus.HELD,
            t('2026-12-07T01:05:00Z'),
          ),
          booking(
            '05:00',
            '05:45',
            BookingStatus.HELD,
            t('2026-12-07T00:59:00Z'),
          ),
          booking('06:00', '06:45', BookingStatus.CANCELLED),
        ],
      }),
    );
    expect(slots).not.toContain('02:00');
    expect(slots).not.toContain('01:30'); // would run into the 02:00 booking
    expect(slots).toContain('01:15');
    expect(slots).not.toContain('04:00');
    expect(slots).toContain('05:00');
    expect(slots).toContain('06:00');
    expect(slots).not.toContain('08:00');
    expect(slots.at(-1)).toBe('07:15');
  });

  it('keeps the working-hours grid after a booking that ends off it', () => {
    const slots = starts(
      input({
        bookings: [
          {
            staffId: MAYA,
            startAt: t('2026-12-07T03:30:00Z'),
            endAt: t('2026-12-07T04:10:00Z'),
            status: BookingStatus.CONFIRMED,
            holdExpiresAt: null,
          },
        ],
      }),
    );
    expect(slots).toEqual(['04:15', '04:30', '04:45']);
  });

  it('ignoreBookingId frees the booking being rescheduled (F07), and only it', () => {
    const bookings = [
      {
        id: 'b-mine',
        staffId: MAYA,
        startAt: t('2026-12-07T03:30:00Z'),
        endAt: t('2026-12-07T04:15:00Z'),
        status: BookingStatus.CONFIRMED,
        holdExpiresAt: null,
      },
      {
        id: 'b-other',
        staffId: MAYA,
        startAt: t('2026-12-07T04:45:00Z'),
        endAt: t('2026-12-07T05:30:00Z'),
        status: BookingStatus.CONFIRMED,
        holdExpiresAt: null,
      },
    ];
    expect(starts(input({ bookings }))).toEqual([]);
    expect(starts(input({ bookings, ignoreBookingId: 'b-mine' }))).toEqual([
      '03:30',
      '03:45',
      '04:00',
    ]);
  });

  it('applies minimum notice and the horizon', () => {
    expect(
      starts(input({ now: t('2026-12-07T03:00:00Z'), minNoticeMin: 60 })),
    ).toEqual(['04:00', '04:15', '04:30', '04:45']);

    // Horizon ends at 04:00 on the Monday: only earlier starts.
    expect(
      starts(input({ now: t('2026-11-07T04:00:00Z'), maxHorizonDays: 30 })),
    ).toEqual(['03:30', '03:45']);
  });

  it('clips occurrences to the validity of the row', () => {
    expect(
      starts(
        input({
          staff: [
            {
              id: MAYA,
              workingHours: [
                { ...monday0330For2h, validTo: t('2026-12-07T04:30:00Z') },
              ],
              timeOff: [],
            },
          ],
        }),
      ),
    ).toEqual(['03:30', '03:45']);
  });

  it('lists every calendar, sorted by start then staff', () => {
    const slots = referenceAvailability(
      input({
        staff: [
          {
            id: RAVI,
            workingHours: [{ weekday: 1, startMinute: 240, durationMin: 60 }],
            timeOff: [],
          },
          { id: MAYA, workingHours: [monday0330For2h], timeOff: [] },
        ],
      }),
    );
    expect(
      slots
        .filter((s) => s.startsAt.toISOString().endsWith('04:00:00.000Z'))
        .map((s) => s.staffId),
    ).toEqual([MAYA, RAVI]);
  });

  it('returns nothing when notice pushes past the window', () => {
    expect(
      referenceAvailability(input({ now: t('2026-12-08T00:00:00Z') })),
    ).toEqual([]);
  });
});
