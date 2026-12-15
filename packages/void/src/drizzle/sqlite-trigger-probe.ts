import { spawnSync } from 'node:child_process';
import { readFileSync, writeSync } from 'node:fs';
import { getTableColumns, getTableName, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { CasingCache } from 'drizzle-orm/casing';
import { createSeedModuleLoader } from '../cli/db-seed-loader.ts';
import type { DatabaseCasing } from '../config.ts';
import { isSQLiteTrigger } from '../runtime/db/schema/sqlite-trigger.ts';
import type { SQLiteTrigger } from '../runtime/db/schema/sqlite-trigger.ts';
import { MANAGED_TRIGGER_MARKER, quoteSqliteIdentifier } from './sqlite-triggers.ts';
import type { SqliteTriggerDefinition } from './sqlite-triggers.ts';

/**
 * Loads the project's Drizzle schema in a child process and renders the `sqliteTrigger`
 * exports to SQL. Project code runs in the child, as it does in drizzle-kit, so callers choose
 * its environment: the deploy drift check passes one without credentials. The child writes its
 * result to fd 3, so schema modules may print freely.
 */

/** argv[2] marker that runs this module as the child. */
const PROBE_MARKER = '__void-sqlite-trigger-probe__';
const RESULT_FD = 3;

/** The project root, its schema modules (`schemaModuleFiles`) and `database.casing`. */
export type SqliteTriggerProbeInput = {
  root: string;
  files: Array<string>;
  casing?: DatabaseCasing;
};
type SqliteTriggerProbeOutput =
  | { ok: true; triggers: Array<SqliteTriggerDefinition> }
  | { ok: false; error: string };

/**
 * The triggers the project's schema declares, rendered as `void db generate` writes them.
 * Throws when the schema cannot be loaded or a trigger is invalid.
 */
export function readDeclaredSqliteTriggers(
  input: SqliteTriggerProbeInput,
  env: NodeJS.ProcessEnv = process.env,
): Array<SqliteTriggerDefinition> {
  const { root, files } = input;
  if (files.length === 0) {
    return [];
  }
  const child = spawnSync(process.execPath, [import.meta.filename, PROBE_MARKER], {
    cwd: root,
    env,
    input: JSON.stringify(input),
    stdio: ['pipe', 'inherit', 'inherit', 'pipe'],
    encoding: 'utf8',
  });
  const output = child.output?.[RESULT_FD];
  let result: SqliteTriggerProbeOutput | undefined;
  try {
    result = output ? (JSON.parse(String(output)) as SqliteTriggerProbeOutput) : undefined;
  } catch {
    result = undefined;
  }
  if (!result) {
    throw new Error(
      `db: Could not load the triggers from your Drizzle schema (${child.error?.message ?? `exit ${String(child.status ?? child.signal)}`}).`,
    );
  }
  if (!result.ok) {
    throw new Error(`db: Could not load the triggers from your Drizzle schema.\n${result.error}`);
  }
  return result.triggers;
}

function renderSql(chunk: SQL, casing: CasingCache, trigger: string): string {
  const query = chunk.toQuery({
    casing,
    escapeName: quoteSqliteIdentifier,
    escapeParam: () => '?',
    escapeString: (value) => `'${value.replaceAll("'", "''")}'`,
    inlineParams: true,
    // Render columns without their table, as drizzle-kit does for index expressions.
    invokeSource: 'indexes',
  });
  if (query.params.length > 0) {
    throw new Error(`Trigger ${trigger} has a value that cannot be written into SQL.`);
  }
  return query.sql.trim().replace(/;+$/, '');
}

/** The rows a trigger's callbacks get: only those its event has. */
type SqliteTriggerProbeRows = { NEW?: Record<string, SQL>; OLD?: Record<string, SQL> };

export function renderSqliteTrigger(
  trigger: SQLiteTrigger,
  casing: CasingCache,
): SqliteTriggerDefinition {
  const { config } = trigger;
  const { on, timing, event, of } = config;
  if (!trigger.name) {
    throw new Error('A trigger needs a name.');
  }
  if (of?.length && event !== 'update') {
    throw new Error(
      `Trigger ${trigger.name} sets \`of\`, which only applies to \`event: 'update'\`.`,
    );
  }
  const columns = Object.entries(getTableColumns(on));
  const row = (prefix: 'NEW' | 'OLD') =>
    Object.fromEntries(
      columns.map(([key, column]) => [
        key,
        sql.raw(`${prefix}.${quoteSqliteIdentifier(casing.getColumnCasing(column))}`),
      ]),
    ) as Record<string, SQL>;
  // SQLite has no OLD row in an INSERT trigger and no NEW row in a DELETE trigger, so leave it out:
  // `'NEW' in rows` and `{ ...rows }` see only the rows the event has. Reading the missing one
  // fails here, by name, rather than with `no such column` on the first write.
  const missing = event === 'insert' ? 'OLD' : event === 'delete' ? 'NEW' : undefined;
  const present: SqliteTriggerProbeRows = {};
  if (missing !== 'NEW') {
    present.NEW = row('NEW');
  }
  if (missing !== 'OLD') {
    present.OLD = row('OLD');
  }
  const rows = new Proxy(present, {
    get(target, key, receiver) {
      if (key === missing) {
        throw new Error(
          `Trigger ${trigger.name} runs on ${event.toUpperCase()}, which has no ${missing} row.`,
        );
      }
      // oxlint-disable-next-line quality/no-reflect-get -- Forward every other key, prototype members included.
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
  // The event's own rows, which is what the callback's type promises.
  const statements = [config.run(rows as Required<SqliteTriggerProbeRows>)]
    .flat()
    .map((statement) => renderSql(statement, casing, trigger.name));
  if (statements.length === 0) {
    throw new Error(`Trigger ${trigger.name} has no statements to run.`);
  }
  const table = getTableName(on);
  const head =
    `CREATE TRIGGER ${quoteSqliteIdentifier(trigger.name)} ${MANAGED_TRIGGER_MARKER}\n` +
    `${timing.toUpperCase()} ${event.toUpperCase()}` +
    (of?.length
      ? ` OF ${of.map((column) => quoteSqliteIdentifier(casing.getColumnCasing(column))).join(', ')}`
      : '') +
    ` ON ${quoteSqliteIdentifier(table)}\nFOR EACH ROW` +
    (config.when
      ? ` WHEN ${renderSql(config.when(rows as Required<SqliteTriggerProbeRows>), casing, trigger.name)}`
      : '');
  return {
    name: trigger.name,
    table,
    sql: `${head}\nBEGIN\n${statements.map((statement) => `  ${statement};`).join('\n')}\nEND;`,
  };
}

async function runProbe(): Promise<void> {
  let result: SqliteTriggerProbeOutput;
  try {
    const input = JSON.parse(readFileSync(0, 'utf8')) as SqliteTriggerProbeInput;
    const casing = new CasingCache(input.casing);
    const loader = createSeedModuleLoader(input.root, input.files[0]);
    try {
      const found = new Map<string, SQLiteTrigger>();
      for (const file of input.files) {
        for (const value of Object.values(await loader.importModule(file))) {
          if (!isSQLiteTrigger(value)) {
            continue;
          }
          const key = value.name.toLowerCase();
          const other = found.get(key);
          if (other && other !== value) {
            throw new Error(`Two triggers are named ${value.name}. Trigger names must be unique.`);
          }
          found.set(key, value);
        }
      }
      result = {
        ok: true,
        triggers: [...found.values()].map((trigger) => renderSqliteTrigger(trigger, casing)),
      };
    } finally {
      loader.close();
    }
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  writeSync(RESULT_FD, JSON.stringify(result));
}

if (process.argv[2] === PROBE_MARKER) {
  await runProbe();
}
