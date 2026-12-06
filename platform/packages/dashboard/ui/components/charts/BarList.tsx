// A ranked list as plain HTML rows: the name, a bar behind it sized to the
// largest row, and the count. Used for pages, referrers, countries, devices,
// browsers and bot labels.
import { formatCount, formatFull } from './format.ts';
import { percentOf } from './scale.ts';

export type BarListRow = Readonly<{
  key: string;
  label: string;
  /** Second line in smaller text, such as a bot's group. */
  detail?: string;
  value: number;
}>;

export type BarListProps = Readonly<{
  /** Accessible name of the list, such as "Top pages". */
  label: string;
  rows: ReadonlyArray<BarListRow>;
  emptyText: string;
}>;

export default function BarList({ label, rows, emptyText }: BarListProps) {
  if (rows.length === 0) {
    return <p className="chart-empty">{emptyText}</p>;
  }
  const max = Math.max(...rows.map((row) => row.value));
  return (
    <ol className="bar-list" aria-label={label}>
      {rows.map((row) => (
        <li key={row.key} className="bar-list-row">
          <span
            className="bar-list-bar"
            style={{ width: `${percentOf(row.value, max)}%` }}
            aria-hidden
          />
          <span className="bar-list-label">
            {row.label}
            {row.detail && <span className="bar-list-detail">{row.detail}</span>}
          </span>
          <span className="bar-list-value" title={formatFull(row.value)}>
            {formatCount(row.value)}
          </span>
        </li>
      ))}
    </ol>
  );
}
