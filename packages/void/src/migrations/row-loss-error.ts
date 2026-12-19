/** The rows a migration's `DROP TABLE` deletes or changes in other tables. */
export type MigrationRowLoss = { dropped: Array<string>; tables: Array<string> };

export function describeRowLoss({ name, loss }: { name: string; loss: MigrationRowLoss }): string {
  return `${name} drops ${loss.dropped.join(', ')}, which changes ${loss.tables.join(', ')}`;
}

/**
 * Explain why pending migrations are refused, and what to do. Also runs in the deployed Worker,
 * which knows only the file names.
 */
export function formatRowLossError({
  losses,
  names,
  applied,
  directory = 'db/migrations',
  journal = true,
  local = false,
}: {
  /** The refused migrations, in order. */
  losses: Array<{ name: string; loss: MigrationRowLoss }>;
  /** Every migration file, in order. */
  names: Array<string>;
  applied: ReadonlySet<string>;
  directory?: string;
  /** Whether drizzle-kit tracks the files in `meta/_journal.json`. */
  journal?: boolean;
  /** Whether this is the local database. */
  local?: boolean;
}): string {
  const lines = [
    'These pending migrations would delete rows in other tables, or clear their references:',
    ...losses.map((entry) => `  - ${describeRowLoss(entry)}`),
    '',
    'Dropping a table on D1 runs the ON DELETE actions of tables that reference it. PRAGMA foreign_keys=OFF does not prevent that. No migration was applied.',
  ];
  // Snapshots build on each other, so a file can only go together with every later one.
  const remove = names.slice(names.indexOf(losses[0].name));
  if (journal && !remove.some((name) => applied.has(name))) {
    lines.push(
      '',
      'If no database has applied them, delete these and run `void db generate` again. It now writes migrations that keep the rows:',
      ...remove.flatMap((name) => {
        const tag = name.replace(/\.sql$/, '');
        return [
          `  - ${directory}/${name}`,
          `  - ${directory}/meta/${tag.split('_')[0]}_snapshot.json`,
          `  - the "${tag}" entry in ${directory}/meta/_journal.json`,
        ];
      }),
    );
  }
  lines.push(
    '',
    'If a teammate or another environment has already applied one of them, keep its file name, snapshot and journal entry, and replace only its SQL.',
    ...(local
      ? [
          'If you can lose your local data, `void db reset` applies every migration to a new database.',
        ]
      : []),
    'If you wrote the SQL yourself and mean to lose the rows, delete them with DELETE FROM before the DROP TABLE.',
    'See https://void.cloud/reference/cli/database#void-db-migrate-related-rows',
  );
  return lines.join('\n');
}
