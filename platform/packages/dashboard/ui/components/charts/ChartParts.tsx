// Pieces every chart shares: the legend under it and the "Show numbers" table,
// so no number is shown only as a shape or a color.
import { formatFull } from './format.ts';
import { chartColor } from './scale.ts';

export type LegendItem = Readonly<{ key: string; name: string; total?: number }>;

export function ChartLegend({ items }: { items: ReadonlyArray<LegendItem> }) {
  return (
    <ul className="chart-legend">
      {items.map((item, index) => (
        <li key={item.key}>
          <span className="chart-swatch" style={{ background: chartColor(index) }} aria-hidden />
          {item.name}
          {item.total === undefined ? null : (
            <>
              {' '}
              <span className="chart-legend-value">{formatFull(item.total)}</span>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

export function NumbersTable({
  caption,
  columns,
  rows,
}: {
  caption: string;
  columns: ReadonlyArray<string>;
  rows: ReadonlyArray<Readonly<{ label: string; values: ReadonlyArray<number | string> }>>;
}) {
  return (
    <details className="chart-numbers">
      <summary>Show numbers</summary>
      <div className="chart-table-scroll">
        <table className="chart-table">
          <caption>{caption}</caption>
          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column} scope="col">
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label}>
                <th scope="row">{row.label}</th>
                {row.values.map((value, index) => (
                  <td key={columns[index + 1] ?? index}>
                    {typeof value === 'string' ? value : formatFull(value)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

/** A deploy (or another event) drawn as a vertical line at the bucket it falls in. */
export type ChartMarker = Readonly<{ key: string; index: number; label: string }>;

/** The marker lines inside a chart's SVG; `x` is the position of bucket `index`. */
export function MarkerLines({
  markers,
  x,
  top,
  bottom,
}: {
  markers: ReadonlyArray<ChartMarker>;
  x: (index: number) => number;
  top: number;
  bottom: number;
}) {
  return (
    <g className="chart-markers" aria-hidden>
      {markers.map((marker) => {
        const at = Math.round(x(marker.index) * 100) / 100;
        return (
          <line key={marker.key} className="chart-marker" x1={at} x2={at} y1={top} y2={bottom}>
            <title>{marker.label}</title>
          </line>
        );
      })}
    </g>
  );
}

/** The markers as text under the chart, so they are not shown only as lines. */
export function MarkerList({ markers }: { markers: ReadonlyArray<ChartMarker> }) {
  if (markers.length === 0) {
    return null;
  }
  return (
    <p className="chart-marker-list">
      <span className="chart-marker-swatch" aria-hidden />
      {markers.map((marker) => marker.label).join(' · ')}
    </p>
  );
}
