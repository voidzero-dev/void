// One stacked bar per time bucket, a segment per series (people, then each
// bot label). Inline SVG; series past the six chart colors fold into one.
import { ChartLegend, MarkerLines, MarkerList, NumbersTable } from './ChartParts.tsx';
import type { ChartMarker } from './ChartParts.tsx';
import { formatCount, formatFull } from './format.ts';
import type { ChartRow, ChartSeries } from './scale.ts';
import { bandLayout, chartColor, foldSeries, niceTicks, round2, scaleLinear } from './scale.ts';

const WIDTH = 640;
const HEIGHT = 200;
const PAD = { top: 8, right: 8, bottom: 24, left: 44 } as const;
const BAR_GAP = 2;

export type StackedBarChartProps = Readonly<{
  /** Accessible name, such as "Visitors by type, last 7 days". */
  label: string;
  series: ReadonlyArray<ChartSeries>;
  /** One row per bar; `values` follow `series`. */
  rows: ReadonlyArray<ChartRow>;
  /** Name of the folded series when there are more series than colors. */
  otherName: string;
  emptyText: string;
  /** Deploys inside the range, by bucket. */
  markers?: ReadonlyArray<ChartMarker>;
}>;

function sum(values: ReadonlyArray<number>): number {
  return values.reduce((total, value) => total + value, 0);
}

/** One sentence that says what the chart shows, for screen readers. */
function stackedBarSummary(
  label: string,
  series: ReadonlyArray<ChartSeries>,
  rows: ReadonlyArray<ChartRow>,
): string {
  const totals = series.map((item, index) => ({
    name: item.name,
    total: sum(rows.map((row) => row.values[index] ?? 0)),
  }));
  const range = rows.length > 0 ? ` from ${rows[0].label} to ${rows.at(-1)?.label ?? ''}` : '';
  const parts = totals.map((item) => `${item.name} ${formatFull(item.total)}`).join(', ');
  return `${label}${range}: ${parts}.`;
}

export default function StackedBarChart(props: StackedBarChartProps) {
  const { series, rows } = foldSeries(props.series, props.rows, props.otherName);
  const rowTotals = rows.map((row) => sum(row.values));
  if (rows.length === 0 || series.length === 0 || rowTotals.every((total) => total <= 0)) {
    return <p className="chart-empty">{props.emptyText}</p>;
  }
  const ticks = niceTicks(Math.max(...rowTotals));
  const top = ticks.at(-1) ?? 1;
  const left = PAD.left;
  const right = WIDTH - PAD.right;
  const bottom = HEIGHT - PAD.bottom;
  const y = scaleLinear([0, top], [bottom, PAD.top]);
  const bands = bandLayout(rows.length, left, right, BAR_GAP);
  const labelIndexes = [...new Set([0, Math.floor((rows.length - 1) / 2), rows.length - 1])];

  return (
    <figure className="chart">
      <svg
        className="chart-svg"
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="img"
        aria-label={stackedBarSummary(props.label, series, rows)}
      >
        <g className="chart-grid" aria-hidden>
          {ticks.map((tick) => (
            <g key={tick}>
              <line x1={left} x2={right} y1={round2(y(tick))} y2={round2(y(tick))} />
              <text x={left - 6} y={round2(y(tick))} textAnchor="end" dominantBaseline="middle">
                {formatCount(tick)}
              </text>
            </g>
          ))}
          {labelIndexes.map((index, position) => (
            <text
              key={index}
              x={round2(
                position === 0
                  ? bands.x(index)
                  : position === labelIndexes.length - 1
                    ? bands.x(index) + bands.width
                    : bands.x(index) + bands.width / 2,
              )}
              y={HEIGHT - 6}
              textAnchor={
                position === 0 ? 'start' : position === labelIndexes.length - 1 ? 'end' : 'middle'
              }
            >
              {rows[index].label}
            </text>
          ))}
        </g>
        {rows.map((row, rowIndex) => {
          let base = 0;
          return (
            <g key={row.label}>
              {row.values.map((value, index) => {
                if (value <= 0) {
                  return null;
                }
                const y0 = y(base);
                base += value;
                const y1 = y(base);
                return (
                  <rect
                    key={series[index].key}
                    className="chart-segment"
                    x={round2(bands.x(rowIndex))}
                    y={round2(y1)}
                    width={round2(bands.width)}
                    height={round2(Math.max(y0 - y1, 0.5))}
                    style={{ fill: chartColor(index) }}
                  />
                );
              })}
              <rect
                className="chart-hit"
                x={round2(left + rowIndex * bands.step)}
                y={PAD.top}
                width={round2(bands.step)}
                height={bottom - PAD.top}
              >
                <title>
                  {`${row.label}: ${series
                    .map((item, index) => `${item.name} ${formatFull(row.values[index] ?? 0)}`)
                    .join(', ')}`}
                </title>
              </rect>
            </g>
          );
        })}
        <MarkerLines
          markers={props.markers ?? []}
          x={(index) => bands.x(index) + bands.width / 2}
          top={PAD.top}
          bottom={bottom}
        />
      </svg>
      <MarkerList markers={props.markers ?? []} />
      <ChartLegend
        items={series.map((item, index) => ({
          key: item.key,
          name: item.name,
          total: sum(rows.map((row) => row.values[index] ?? 0)),
        }))}
      />
      <NumbersTable
        caption={props.label}
        columns={['Time (UTC)', ...series.map((item) => item.name)]}
        rows={rows}
      />
    </figure>
  );
}
