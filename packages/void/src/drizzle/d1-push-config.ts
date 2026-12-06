import { globSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Config } from 'drizzle-kit';
import { getTableName, getViewName, is } from 'drizzle-orm';
import { SQLiteTable, SQLiteView } from 'drizzle-orm/sqlite-core';
import { escape } from 'minimatch';
import { resolve } from 'pathslash';

const require = createRequire(import.meta.url);
// Kit filters only the live database. Keep explicitly declared tables and views visible
// on both sides of its diff. Loading them in Kit's process reuses its TS loader and cache.
export function d1PushConfig(
  config: Config & { schema: string | Array<string>; tablesFilter: Array<string> },
): Config {
  const filters = new Set(config.tablesFilter);
  for (const file of globSync(config.schema)) {
    const schema = require(resolve(file)) as Record<string, unknown>;
    for (const value of Object.values(schema)) {
      const name = is(value, SQLiteTable)
        ? getTableName(value)
        : is(value, SQLiteView)
          ? getViewName(value)
          : undefined;
      if (name !== undefined) {
        filters.delete(`!${escape(name, { magicalBraces: true })}`);
      }
    }
  }
  return { ...config, tablesFilter: [...filters] };
}
