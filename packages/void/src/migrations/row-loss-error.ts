/** What a migration does to other tables by dropping one they reference. */
export type MigrationRowLoss = {
  dropped: Array<string>;
  /** Tables that lose rows. */
  deleted: Array<string>;
  /** Tables whose rows stay but lose their reference. */
  cleared: Array<{ table: string; columns: Array<string> }>;
  /** In a deployed plan: nothing is lost unless this migration was applied before. */
  onlyAfter?: string;
};

export type RefusedMigration = { name: string; loss: MigrationRowLoss };

export function describeRowLoss({ name, loss }: RefusedMigration): string {
  const effects = [
    ...(loss.deleted.length > 0 ? [`deletes rows in ${loss.deleted.join(', ')}`] : []),
    ...loss.cleared.map(({ table, columns }) => `clears ${columns.join(', ')} in ${table}`),
  ];
  return `${name} drops ${loss.dropped.join(', ')}: ${effects.join('; ')}`;
}

/** Explain why pending migrations are refused, and what to do. Also runs in the deployed Worker. */
export function formatRowLossError(
  refused: Array<RefusedMigration>,
  {
    remove,
    local = false,
  }: {
    /** What to delete before generating again, if that is possible and the paths are known. */
    remove?: Array<string>;
    /** Whether this is the local database. */
    local?: boolean;
  } = {},
): string {
  const changes = new Set(
    refused.flatMap(({ loss }) => [
      ...loss.deleted.map((table) => `DELETE FROM \`${table}\`;`),
      ...loss.cleared.map(
        ({ table, columns }) =>
          `UPDATE \`${table}\` SET ${columns.map((column) => `\`${column}\` = NULL`).join(', ')};`,
      ),
    ]),
  );
  return [
    'These pending migrations would change rows in other tables:',
    ...refused.map((entry) => `  - ${describeRowLoss(entry)}`),
    '',
    'When a migration drops a table, D1 runs the ON DELETE actions of the tables that reference it. PRAGMA foreign_keys=OFF does not prevent that. No migration was applied.',
    '',
    ...(remove
      ? [
          'If no database has applied them, first copy any SQL you wrote yourself out of the files below. Then delete these and run `void db generate` again. It writes your schema changes so that they keep the rows, but does not bring your own SQL back:',
          ...remove.map((entry) => `  - ${entry}`),
          '',
        ]
      : [
          'If Void generated them and no database has applied them or a later migration, delete them and generate them again. The page below lists what to delete.',
        ]),
    'If a teammate or another environment has already applied one of them, keep its file name, snapshot and journal entry, and replace only its SQL.',
    ...(local
      ? [
          'If you can lose your local data, `void db reset` applies every migration to a new database.',
        ]
      : []),
    'If you mean to make these changes, write them before the DROP TABLE:',
    ...[...changes].map((change) => `  ${change}`),
    'See https://void.cloud/reference/cli/database#void-db-migrate-related-rows',
  ].join('\n');
}
