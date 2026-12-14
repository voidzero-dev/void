// Values over time as lines, one per series (such as p50 and p95 latency per
// request type). A missing value breaks its line. Inline SVG with a hover target
// per bucket and the numbers in a table.
import { MarkerLines, MarkerList } from './ChartParts.tsx';
import type { ChartMarker } from './ChartParts.tsx';
import { chartColor, niceTicks, pointX, round2, scaleLinear } from './scale.ts';
import type { ChartSeries } from './scale.ts';

const WIDTH = 640;
const HEIGHT = 200;
const PAD = { top: 8, right: 8, bottom: 24, left: 52 } as const;

export type LineRow = Readonly<{
  label: string;
  values: ReadonlyArray<number | null>;
  /** The values are estimates (shown with ≈ in the table and tooltip). */
  approx?: boolean;
}>;

export type LineChartProps = Readonly<{
  label: string;
  series: ReadonlyArray<ChartSeries>;
  rows: ReadonlyArray<LineRow>;
  /** Axis, tooltip and table text for a value, such as `120 ms`. */
  format: (value: number) => string;
  emptyText: string;
  markers?: ReadonlyArray<ChartMarker>;
}>;

/** `M`/`L` segments through the points that have a value; a gap starts a new `M`. */
export function brokenLinePath(
  xs: ReadonlyArray<number>,
  ys: ReadonlyArray<number | null>,
): string {
  const parts: Array<string> = [];
  let open = false;
  for (const [index, y] of ys.entries()) {
    if (y === null) {
      open = false;
      continue;
    }
    parts.push(`${open ? 'L' : 'M'}${round2(xs[index] ?? 0)},${round2(y)}`);
    open = true;
  }
  return parts.join(' ');
}

export default function LineChart(props: LineChartProps) {
  const { series, rows, format, emptyText } = props;
  const all = rows.flatMap((row) => row.values.filter((value): value is number => value !== null));
  if (rows.length === 0 || series.length === 0 || all.length === 0) {
    return <p className="chart-empty">{emptyText}</p>;
  }
  const ticks = niceTicks(Math.max(...all));
  const top = ticks.at(-1) ?? 1;
  const left = PAD.left;
  const right = WIDTH - PAD.right;
  const bottom = HEIGHT - PAD.bottom;
  const y = scaleLinear([0, top], [bottom, PAD.top]);
  const xs = rows.map((_, index) => pointX(index, rows.length, left, right));
  const step = rows.length > 1 ? (right - left) / (rows.length - 1) : right - left;
  const labelIndexes = [...new Set([0, Math.floor((rows.length - 1) / 2), rows.length - 1])];
  const cell = (row: LineRow, value: number | null) =>
    value === null ? '–' : `${row.approx ? '≈ ' : ''}${format(value)}`;

  return (
    <figure className="chart">
      <svg
        className="chart-svg"
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="img"
        aria-label={`${props.label}: ${series.map((item) => item.name).join(', ')}, from ${rows[0].label} to ${rows.at(-1)?.label ?? ''}.`}
      >
        <g className="chart-grid" aria-hidden>
          {ticks.map((tick) => (
            <g key={tick}>
              <line x1={left} x2={right} y1={round2(y(tick))} y2={round2(y(tick))} />
              <text x={left - 6} y={round2(y(tick))} textAnchor="end" dominantBaseline="middle">
                {format(tick)}
              </text>
            </g>
          ))}
          {labelIndexes.map((index, position) => (
            <text
              key={index}
              x={round2(xs[index])}
              y={HEIGHT - 6}
              textAnchor={
                labelIndexes.length === 1
                  ? 'middle'
                  : position === 0
                    ? 'start'
                    : position === labelIndexes.length - 1
                      ? 'end'
                      : 'middle'
              }
            >
              {rows[index].label}
            </text>
          ))}
        </g>
        {series.map((item, index) => (
          <path
            key={item.key}
            className="chart-line"
            style={{ stroke: chartColor(index) }}
            d={brokenLinePath(
              xs,
              rows.map((row) => {
                const value = row.values[index];
                return value === null || value === undefined ? null : y(value);
              }),
            )}
          />
        ))}
        {rows.map((row, index) => (
          <rect
            key={row.label}
            className="chart-hit"
            x={round2(Math.max(left, xs[index] - step / 2))}
            y={PAD.top}
            width={round2(
              Math.min(right, xs[index] + step / 2) - Math.max(left, xs[index] - step / 2),
            )}
            height={bottom - PAD.top}
          >
            <title>
              {`${row.label}: ${series
                .map((item, position) => `${item.name} ${cell(row, row.values[position] ?? null)}`)
                .join(', ')}`}
            </title>
          </rect>
        ))}
        <MarkerLines
          markers={props.markers ?? []}
          x={(index) => xs[index] ?? left}
          top={PAD.top}
          bottom={bottom}
        />
      </svg>
      <MarkerList markers={props.markers ?? []} />
      <ul className="chart-legend">
        {series.map((item, index) => (
          <li key={item.key}>
            <span className="chart-swatch" style={{ background: chartColor(index) }} aria-hidden />
            {item.name}
          </li>
        ))}
      </ul>
      <details className="chart-numbers">
        <summary>Show numbers</summary>
        <div className="chart-table-scroll">
          <table className="chart-table">
            <caption>{props.label}</caption>
            <thead>
              <tr>
                <th scope="col">Time (UTC)</th>
                {series.map((item) => (
                  <th key={item.key} scope="col">
                    {item.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.label}>
                  <th scope="row">{row.label}</th>
                  {series.map((item, index) => (
                    <td key={item.key}>{cell(row, row.values[index] ?? null)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}
