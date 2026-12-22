import { formatInr, paiseSchema, percentOfPaise } from './money.js';

describe('formatInr', () => {
  it.each([
    [0, '₹0.00'],
    [5, '₹0.05'],
    [49_900, '₹499.00'],
    [123_456, '₹1,234.56'],
    [10_000_000, '₹1,00,000.00'], // Indian grouping
  ])('%i paise → %s', (paise, expected) => {
    expect(formatInr(paise)).toBe(expected);
  });

  it.each([1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'refuses %s (not integer paise)',
    (value) => {
      expect(() => formatInr(value)).toThrow(/integer number of paise/);
    },
  );
});

describe('paiseSchema', () => {
  it('accepts non-negative integers only', () => {
    expect(paiseSchema.safeParse(49_900).success).toBe(true);
    expect(paiseSchema.safeParse(0).success).toBe(true);
    expect(paiseSchema.safeParse(499.5).success).toBe(false);
    expect(paiseSchema.safeParse(-1).success).toBe(false);
    expect(paiseSchema.safeParse('49900').success).toBe(false);
  });
});

describe('percentOfPaise', () => {
  it.each([
    [19_999, 1_250, 2_500], // 2499.875 → 2500
    [10_001, 5_000, 5_001], // 5000.5 rounds half up
    [10_003, 5_000, 5_002], // 5001.5 rounds half up
    [99, 3_333, 33], // 32.9967 → 33
    [49_900, 0, 0],
    [49_900, 10_000, 49_900],
  ])('%i paise × %i bps → %i', (paise, bps, expected) => {
    expect(percentOfPaise(paise, bps)).toBe(expected);
  });

  it.each([-1, 10_001, 12.5])('refuses %s bps', (bps) => {
    expect(() => percentOfPaise(100, bps)).toThrow(RangeError);
  });

  it('refuses non-integer paise', () => {
    expect(() => percentOfPaise(199.99, 1_000)).toThrow(/integer number/);
  });
});
