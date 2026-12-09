// Pure math for the inline SVG charts: nice axis ticks, linear scales, SVG
// path strings and the series fold. No DOM and no React, so tests can call it.

/** Categorical chart colors, `--chart-1` to `--chart-6` in `ui/styles/tokens.css`. */
export const CHART_COLOR_COUNT = 6;

/** The CSS color of a series slot, 0-based. */
export function chartColor(index: number): string {
  return `var(--chart-${Math.min(Math.max(index, 0), CHART_COLOR_COUNT - 1) + 1})`;
}

/**
 * The smallest "nice" step at or above `raw`: 1, 2, 2.5 or 5 times a power of
 * ten. Counts are whole numbers, so a step is at least 1 and 2.5 is used only
 * from 25 up.
 */
export function niceStep(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 1) {
    return 1;
  }
  let power = 1;
  while (power * 10 <= raw) {
    power *= 10;
  }
  const multipliers = power >= 10 ? [1, 2, 2.5, 5, 10] : [1, 2, 5, 10];
  for (const multiplier of multipliers) {
    if (multiplier * power >= raw) {
      return multiplier * power;
    }
  }
  return 10 * power;
}

/** Axis ticks from 0 to a nice top that is at least `max`, `intervals` steps apart. */
export function niceTicks(max: number, intervals = 4): Array<number> {
  const step = niceStep(max / intervals);
  return Array.from({ length: intervals + 1 }, (_, index) => index * step);
}

/** Map a value in `[d0, d1]` linearly onto `[r0, r1]`; a flat domain maps to `r0`. */
export function scaleLinear(
  [d0, d1]: readonly [number, number],
  [r0, r1]: readonly [number, number],
): (value: number) => number {
  const span = d1 - d0;
  return (value) => (span === 0 ? r0 : r0 + ((value - d0) / span) * (r1 - r0));
}

/** X position of point `index` of `count` spread across `[start, end]`; one point sits in the middle. */
export function pointX(index: number, count: number, start: number, end: number): number {
  return count <= 1 ? (start + end) / 2 : start + (index * (end - start)) / (count - 1);
}

export interface BandLayout {
  /** Distance between band starts. */
  step: number;
  /** Drawn width of each band. */
  width: number;
  /** Left edge of band `index`. */
  x: (index: number) => number;
}

/** Equal bands across `[start, end]`, each with `gap` px kept free between neighbours. */
export function bandLayout(count: number, start: number, end: number, gap: number): BandLayout {
  const step = count > 0 ? (end - start) / count : 0;
  const width = Math.max(step - gap, 1);
  return { step, width, x: (index) => start + index * step + (step - width) / 2 };
}

/** Two decimals are enough for SVG coordinates and keep the markup short. */
export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** `M x,y L x,y ...` through the points. */
export function linePath(xs: ReadonlyArray<number>, ys: ReadonlyArray<number>): string {
  return xs
    .map((x, index) => `${index === 0 ? 'M' : 'L'}${round2(x)},${round2(ys[index] ?? 0)}`)
    .join(' ');
}

/** A closed band: along `tops` left to right, back along `bottoms` right to left. */
export function areaPath(
  xs: ReadonlyArray<number>,
  tops: ReadonlyArray<number>,
  bottoms: ReadonlyArray<number>,
): string {
  if (xs.length === 0) {
    return '';
  }
  const back = xs
    .map((x, index) => `L${round2(x)},${round2(bottoms[index] ?? 0)}`)
    .reverse()
    .join(' ');
  return `${linePath(xs, tops)} ${back} Z`;
}

/** Share of `max` as a percentage from 0 to 100, for bar widths. */
export function percentOf(value: number, max: number): number {
  if (!(max > 0) || !(value > 0)) {
    return 0;
  }
  return Math.min(100, round2((value / max) * 100));
}

export type ChartSeries = Readonly<{ key: string; name: string }>;
export type ChartRow = Readonly<{ label: string; values: ReadonlyArray<number> }>;

export interface FoldedSeries {
  series: Array<ChartSeries>;
  rows: Array<ChartRow>;
}

/**
 * Keep at most `limit` series (one per chart color): the first `limit - 1`
 * stay, the rest are summed into one series named `otherName`.
 */
export function foldSeries(
  series: ReadonlyArray<ChartSeries>,
  rows: ReadonlyArray<ChartRow>,
  otherName: string,
  limit = CHART_COLOR_COUNT,
): FoldedSeries {
  if (series.length <= limit) {
    return { series: [...series], rows: [...rows] };
  }
  const kept = limit - 1;
  return {
    series: [...series.slice(0, kept), { key: 'other', name: otherName }],
    rows: rows.map((row) => ({
      label: row.label,
      values: [
        ...row.values.slice(0, kept),
        row.values.slice(kept).reduce((sum, value) => sum + value, 0),
      ],
    })),
  };
}
