import {
  assertDepositWithinPrice,
  assertTimeRange,
  auditChanges,
} from './catalog.rules.js';

const d = (iso: string) => new Date(iso);

describe('assertTimeRange', () => {
  it('accepts a range that ends after it starts, up to the limit', () => {
    expect(() =>
      assertTimeRange(
        {
          startsAt: d('2026-01-25T18:30:00Z'),
          endsAt: d('2026-01-26T18:30:00Z'),
        },
        90,
      ),
    ).not.toThrow();
    expect(() =>
      assertTimeRange(
        {
          startsAt: d('2026-01-01T00:00:00Z'),
          endsAt: d('2026-04-01T00:00:00Z'),
        },
        90,
      ),
    ).not.toThrow();
  });

  it('refuses empty, inverted and too-long ranges with INVALID_TIME_RANGE', () => {
    const t = d('2026-01-01T00:00:00Z');
    for (const range of [
      { startsAt: t, endsAt: t },
      { startsAt: t, endsAt: d('2025-12-31T00:00:00Z') },
      { startsAt: t, endsAt: d('2026-04-01T00:00:01Z') },
    ]) {
      expect(() => assertTimeRange(range, 90)).toThrow(
        expect.objectContaining({ code: 'INVALID_TIME_RANGE' }),
      );
    }
  });
});

describe('assertDepositWithinPrice', () => {
  it('deposit up to the price is fine; more is DEPOSIT_EXCEEDS_PRICE', () => {
    expect(() =>
      assertDepositWithinPrice({ priceMinor: 50_000, depositMinor: 50_000 }),
    ).not.toThrow();
    expect(() =>
      assertDepositWithinPrice({ priceMinor: 50_000, depositMinor: 50_001 }),
    ).toThrow(expect.objectContaining({ code: 'DEPOSIT_EXCEEDS_PRICE' }));
  });
});

describe('auditChanges', () => {
  it('keeps only changed fields, dates as ISO strings', () => {
    const before = { name: 'A', startsAt: d('2026-01-01T00:00:00Z'), n: 1 };
    const after = { name: 'A', startsAt: d('2026-01-02T00:00:00Z'), n: 1 };
    expect(auditChanges(before, after, ['name', 'startsAt', 'n'])).toEqual({
      before: { startsAt: '2026-01-01T00:00:00.000Z' },
      after: { startsAt: '2026-01-02T00:00:00.000Z' },
    });
  });
});
