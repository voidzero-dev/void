import { PGlite } from '@electric-sql/pglite';

let dataDir: Promise<Blob> | undefined;

async function snapshotEmptyDatabase() {
  const database = await PGlite.create();
  try {
    return await database.dumpDataDir('none');
  } finally {
    await database.close();
  }
}

/** Each isolated test file pays for initdb on its first PostgreSQL case. */
export function emptyPostgresDataDir(): Promise<Blob> {
  return (dataDir ??= snapshotEmptyDatabase());
}

export async function createTestPostgres(): Promise<PGlite> {
  return PGlite.create({ loadDataDir: await emptyPostgresDataDir() });
}

/**
 * A PGlite database as the installer's `pg` connection sees PostgreSQL: `pg`
 * sends a query without values over the simple protocol, which runs several
 * statements. For several statements `pg` returns an array with one result
 * each; the installer reads none of those, so this returns only the last.
 */
export function pgQueryConnection(database: PGlite) {
  return {
    query: async <Row extends Record<string, unknown>>(
      sql: string,
      values?: ReadonlyArray<unknown>,
    ): Promise<{ rows: ReadonlyArray<Row> }> =>
      values?.length
        ? database.query<Row>(sql, [...values])
        : (((await database.exec(sql)).at(-1) as { rows: Array<Row> } | undefined) ?? {
            rows: [],
          }),
  };
}
