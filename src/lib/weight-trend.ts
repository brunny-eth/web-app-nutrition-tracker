/**
 * Smoothed weight trend that tolerates sporadic weigh-ins.
 *
 * The other charts use a 7-day trailing average, which needs two readings inside
 * a week before it draws anything. Weighing in once a week therefore produced no
 * trend line at all, and every third day gave one built from two points.
 *
 * This is an exponential moving average whose smoothing depends on the time since
 * the previous reading rather than on a row count: each new reading pulls the
 * trend toward it by `1 - 0.5^(gapDays / halfLife)`. Consecutive daily weigh-ins
 * barely move it (water-weight noise is damped), a reading after three days moves
 * it about halfway, and one after a week or more moves it most of the way — an
 * old trend says little about today, so the new reading should dominate.
 */

const DAY_MS = 86_400_000;

/** Midday avoids any timezone shifting a date across a boundary. */
export const dateToMs = (d: string) => new Date(d + 'T12:00:00').getTime();

/** Days for a reading's pull on the trend to halve. */
export const WEIGHT_TREND_HALF_LIFE_DAYS = 3.5;

export interface WeightReading {
  date: string;
  weightLbs: number;
}

/**
 * Adds `ts` (epoch ms, for a true time axis so a week's gap looks like a week)
 * and `weightTrend` to each reading. The first reading's trend is null: a single
 * point smoothed against nothing would just redraw it.
 *
 * `points` must be sorted by date, one per day.
 */
export function withWeightTrend<T extends WeightReading>(
  points: T[],
  halfLifeDays: number = WEIGHT_TREND_HALF_LIFE_DAYS
): (T & { ts: number; weightTrend: number | null })[] {
  let trend: number | null = null;
  let prevMs: number | null = null;

  return points.map((point) => {
    const ms = dateToMs(point.date);

    if (trend === null || prevMs === null) {
      trend = point.weightLbs;
      prevMs = ms;
      return { ...point, ts: ms, weightTrend: null };
    }

    const gapDays = Math.max(0, (ms - prevMs) / DAY_MS);
    const pull = 1 - Math.pow(0.5, gapDays / halfLifeDays);
    trend = trend + pull * (point.weightLbs - trend);
    prevMs = ms;

    return { ...point, ts: ms, weightTrend: trend };
  });
}
