// Kept apart from sqlite-trigger-probe.ts, the probe child's entry, so config.ts and discover.ts
// stay out of the child's import graph.
import { getDatabaseCasing, readConfig } from '../config.ts';
import { schemaModuleFiles } from './discover.ts';
import { readDeclaredSqliteTriggers } from './sqlite-trigger-probe.ts';
import type { SqliteTriggerDefinition } from './sqlite-triggers.ts';

/**
 * The `sqliteTrigger` exports of the project's schema, rendered to SQL. The schema loads in a
 * child process with `env`.
 */
export function readSchemaSqliteTriggers(
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): Array<SqliteTriggerDefinition> {
  return readDeclaredSqliteTriggers(
    { root, files: schemaModuleFiles(root), casing: getDatabaseCasing(readConfig(root)) },
    env,
  );
}
