import { describe, it, expect } from 'vitest';
import { withWeightTrend } from './weight-trend';

const readings = (entries: Array<[string, number]>) =>
  entries.map(([date, weightLbs]) => ({ date, weightLbs }));

describe('withWeightTrend', () => {
  it('has no trend for a single reading', () => {
    const [only] = withWeightTrend(readings([['2026-11-01', 180]]));
    expect(only.weightTrend).toBeNull();
  });

  it('draws a trend from weekly weigh-ins', () => {
    // A 7-day trailing average would be null on every one of these.
    const result = withWeightTrend(
      readings([
        ['2026-11-01', 180],
        ['2026-11-08', 179],
        ['2026-11-15', 178],
        ['2026-11-22', 177],
      ])
    );
    expect(result.slice(1).every((p) => p.weightTrend !== null)).toBe(true);
    // A week is two half-lives, so the new reading carries 75% of the weight.
    expect(result[1].weightTrend).toBeCloseTo(179.25, 5);
  });

  it('moves about halfway after a 3.5-day gap', () => {
    const result = withWeightTrend(readings([['2026-11-01', 180], ['2026-11-04', 178]]), 3);
    expect(result[1].weightTrend).toBeCloseTo(179, 5);
  });

  it('damps day-to-day noise for daily weigh-ins', () => {
    const result = withWeightTrend(
      readings([
        ['2026-11-01', 180],
        ['2026-11-02', 182],
        ['2026-11-03', 179],
        ['2026-11-04', 181],
      ])
    );
    for (const p of result.slice(1)) {
      expect(p.weightTrend!).toBeGreaterThan(179.5);
      expect(p.weightTrend!).toBeLessThan(181);
    }
  });

  it('lets a reading after a long break dominate', () => {
    const result = withWeightTrend(readings([['2026-09-01', 190], ['2026-11-01', 180]]));
    expect(result[1].weightTrend).toBeCloseTo(180, 1);
  });

  it('exposes a timestamp so gaps are spaced by time', () => {
    const result = withWeightTrend(readings([['2026-11-01', 180], ['2026-11-08', 179]]));
    expect(result[1].ts - result[0].ts).toBe(7 * 86_400_000);
  });
});
