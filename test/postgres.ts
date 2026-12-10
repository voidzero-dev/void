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
