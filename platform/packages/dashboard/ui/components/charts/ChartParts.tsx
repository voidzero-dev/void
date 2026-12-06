// Pieces every chart shares: the legend under it and the "Show numbers" table,
// so no number is shown only as a shape or a color.
import { formatFull } from './format.ts';
import { chartColor } from './scale.ts';

export type LegendItem = Readonly<{ key: string; name: string; total: number }>;

export function ChartLegend({ items }: { items: ReadonlyArray<LegendItem> }) {
  return (
    <ul className="chart-legend">
      {items.map((item, index) => (
        <li key={item.key}>
          <span className="chart-swatch" style={{ background: chartColor(index) }} aria-hidden />
          {item.name} <span className="chart-legend-value">{formatFull(item.total)}</span>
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
  rows: ReadonlyArray<Readonly<{ label: string; values: ReadonlyArray<number> }>>;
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
                  <td key={columns[index + 1] ?? index}>{formatFull(value)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}
