// Views over time as two stacked areas: AI & bots along the bottom, people on
// top, so the top edge is every view. Inline SVG; each bucket has a hover
// target with a native tooltip, and the numbers are also in a table.
import { ChartLegend, MarkerLines, MarkerList, NumbersTable } from './ChartParts.tsx';
import type { ChartMarker } from './ChartParts.tsx';
import { formatCount, formatFull } from './format.ts';
import { areaPath, linePath, niceTicks, pointX, round2, scaleLinear } from './scale.ts';

type AreaPoint = Readonly<{ label: string; total: number; part: number }>;

const WIDTH = 640;
const HEIGHT = 200;
const PAD = { top: 8, right: 8, bottom: 24, left: 44 } as const;

export type AreaChartProps = Readonly<{
  /** Accessible name, such as "Page views, last 7 days". */
  label: string;
  points: ReadonlyArray<AreaPoint>;
  /** Name of the whole, such as "Views". */
  totalName: string;
  /** Name of the shaded bottom part, such as "AI & bots". */
  partName: string;
  /** The remainder (total minus part), such as "Human". */
  restName: string;
  emptyText: string;
  /** Deploys inside the range, by bucket. */
  markers?: ReadonlyArray<ChartMarker>;
}>;

/** One sentence that says what the chart shows, for screen readers. */
export function areaChartSummary({
  label,
  points,
  totalName,
  partName,
}: Pick<AreaChartProps, 'label' | 'points' | 'totalName' | 'partName'>): string {
  const total = points.reduce((sum, point) => sum + point.total, 0);
  const part = points.reduce((sum, point) => sum + point.part, 0);
  let peak = points[0];
  for (const point of points) {
    if (point.total > (peak?.total ?? 0)) {
      peak = point;
    }
  }
  const range =
    points.length > 0 ? ` from ${points[0].label} to ${points.at(-1)?.label ?? ''}` : '';
  const peakText =
    peak && peak.total > 0 ? ` Peak ${formatFull(peak.total)} at ${peak.label}.` : '';
  return `${label}${range}: ${formatFull(total)} ${totalName.toLowerCase()}, ${formatFull(part)} of them ${partName}.${peakText}`;
}

export default function AreaChart(props: AreaChartProps) {
  const { points, totalName, partName, restName, emptyText } = props;
  if (points.length === 0 || points.every((point) => point.total <= 0)) {
    return <p className="chart-empty">{emptyText}</p>;
  }
  const ticks = niceTicks(Math.max(...points.map((point) => point.total)));
  const top = ticks.at(-1) ?? 1;
  const left = PAD.left;
  const right = WIDTH - PAD.right;
  const bottom = HEIGHT - PAD.bottom;
  const y = scaleLinear([0, top], [bottom, PAD.top]);
  const xs = points.map((_, index) => pointX(index, points.length, left, right));
  const totals = points.map((point) => y(point.total));
  const parts = points.map((point) => y(Math.min(point.part, point.total)));
  const zero = points.map(() => bottom);
  const step = points.length > 1 ? (right - left) / (points.length - 1) : right - left;
  const labelIndexes = [...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1])];

  return (
    <figure className="chart">
      <svg
        className="chart-svg"
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="img"
        aria-label={areaChartSummary(props)}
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
              {points[index].label}
            </text>
          ))}
        </g>
        <path className="chart-area chart-area--rest" d={areaPath(xs, totals, parts)} />
        <path className="chart-area chart-area--part" d={areaPath(xs, parts, zero)} />
        <path className="chart-line chart-line--total" d={linePath(xs, totals)} />
        <path className="chart-line chart-line--part" d={linePath(xs, parts)} />
        {points.map((point, index) => (
          <rect
            key={point.label}
            className="chart-hit"
            x={round2(Math.max(left, xs[index] - step / 2))}
            y={PAD.top}
            width={round2(
              Math.min(right, xs[index] + step / 2) - Math.max(left, xs[index] - step / 2),
            )}
            height={bottom - PAD.top}
          >
            <title>
              {`${point.label}: ${formatFull(point.total)} ${totalName.toLowerCase()}, ${formatFull(point.part)} ${partName}`}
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
      <ChartLegend
        items={[
          {
            key: 'rest',
            name: restName,
            total: points.reduce((sum, point) => sum + Math.max(point.total - point.part, 0), 0),
          },
          {
            key: 'part',
            name: partName,
            total: points.reduce((sum, point) => sum + point.part, 0),
          },
        ]}
      />
      <NumbersTable
        caption={props.label}
        columns={['Time (UTC)', totalName, restName, partName]}
        rows={points.map((point) => ({
          label: point.label,
          values: [point.total, Math.max(point.total - point.part, 0), point.part],
        }))}
      />
    </figure>
  );
}
