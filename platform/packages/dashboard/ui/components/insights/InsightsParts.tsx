// Building blocks of the Insights tabs: tiles, list cards, plain tables and the
// notes under a panel (estimates, incomplete lists, hidden panels).
import type { ReactNode } from 'react';
import BarList from '../charts/BarList.tsx';
import type { BarListRow } from '../charts/BarList.tsx';

export function Tile({
  label,
  value,
  full,
  detail,
}: {
  label: string;
  value: string;
  full?: string;
  detail?: string;
}) {
  return (
    <div className="analytics-tile">
      <dt>{label}</dt>
      <dd title={full}>{value}</dd>
      {detail ? <dd className="analytics-tile-detail">{detail}</dd> : null}
    </div>
  );
}

export function Tiles({ children }: { children: ReactNode }) {
  return <dl className="analytics-tiles">{children}</dl>;
}

export function Section({
  title,
  note,
  children,
}: {
  title: string;
  note?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="security-section">
      <h2>{title}</h2>
      {note ? <p className="dashboard-description">{note}</p> : null}
      {children}
    </section>
  );
}

/** A grey line under a panel; nothing when `text` is empty. */
export function Note({ text }: { text: string | null | undefined }) {
  return text ? <p className="dashboard-description">{text}</p> : null;
}

/**
 * A ranked list in a card. `hiddenText` replaces the list when the platform or the
 * analytics switch keeps it from being shown.
 */
export function ListCard({
  title,
  rows,
  emptyText,
  hiddenText,
  incomplete,
}: {
  title: string;
  rows: ReadonlyArray<BarListRow> | null;
  emptyText: string;
  hiddenText?: string | null;
  incomplete?: boolean;
}) {
  return (
    <section className="analytics-card">
      <h3>{title}</h3>
      {hiddenText || rows === null ? (
        <p className="chart-empty">{hiddenText}</p>
      ) : (
        <>
          <BarList label={title} rows={rows} emptyText={emptyText} />
          {incomplete && rows.length > 0 ? (
            <p className="dashboard-description">Top list may miss items.</p>
          ) : null}
        </>
      )}
    </section>
  );
}

export function Cards({ children }: { children: ReactNode }) {
  return <div className="analytics-cards">{children}</div>;
}

export type TableColumn = Readonly<{ title: string; numeric?: boolean }>;

/** A plain table; every cell is text, so visitor-controlled values are never markup. */
export function DataTable({
  caption,
  columns,
  rows,
  emptyText,
}: {
  caption: string;
  columns: ReadonlyArray<TableColumn>;
  rows: ReadonlyArray<Readonly<{ key: string; cells: ReadonlyArray<string> }>>;
  emptyText: string;
}) {
  if (rows.length === 0) {
    return <p className="chart-empty">{emptyText}</p>;
  }
  return (
    <div className="insights-table-scroll">
      <table className="insights-table">
        <caption>{caption}</caption>
        <thead>
          <tr>
            {columns.map((column) => (
              <th
                key={column.title}
                scope="col"
                className={column.numeric ? 'insights-num' : undefined}
              >
                {column.title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key}>
              {row.cells.map((cell, index) => (
                <td
                  key={columns[index]?.title ?? index}
                  className={columns[index]?.numeric ? 'insights-num' : undefined}
                >
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
