import { describe, it, expect } from 'vitest';
import { profitChartRange } from '../chartRange.js';

describe('profitChartRange', () => {
  it('全系列を通した最小・最大を返し、0 を必ず含める', () => {
    const points = [
      { c: 10, e: 12, s: -3, n: 13 },
      { c: 40, e: 35, s: 20, n: 20 },
    ];
    expect(profitChartRange(points)).toEqual({ min: -3, max: 40 });
    expect(profitChartRange([{ c: 5, e: 6, s: 7, n: 8 }])).toEqual({ min: 0, max: 8 });
    expect(profitChartRange([])).toEqual({ min: 0, max: 0 });
  });

  it('数十万ポイントでも RangeError にならない', () => {
    const points = Array.from({ length: 300_000 }, (_, i) => ({ c: i, e: -i, s: i * 2, n: -i * 2 }));
    expect(() => profitChartRange(points)).not.toThrow();
    expect(profitChartRange(points)).toEqual({ min: -599_998, max: 599_998 });
  });
});
