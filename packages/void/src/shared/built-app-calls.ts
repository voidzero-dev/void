import { existsSync, readFileSync, rmSync } from 'node:fs';
import type { AppCallGate } from '@void/deploy-core';
import { writeFileAtomic } from './atomic-write.ts';

/** Beside the Worker directory, so no deploy uploads it as a module. */
const builtAppCallsPath = (workerDir: string) => `${workerDir.replace(/\/+$/, '')}.app-calls.json`;

/**
 * Records which apps the Worker in `workerDir` lets call it, as it was compiled. A deploy sends,
 * checks and prints this: a build can write route files, and put them back, around its compilation.
 */
export function recordBuiltAppCalls(workerDir: string, gate: AppCallGate | undefined): void {
  if (gate) {
    writeFileAtomic(builtAppCallsPath(workerDir), JSON.stringify(gate));
  } else {
    rmSync(builtAppCallsPath(workerDir), { force: true });
  }
}

/** What `recordBuiltAppCalls` wrote, or `undefined` for a Worker without `callers`. */
export function readBuiltAppCalls(workerDir: string): AppCallGate | undefined {
  const path = builtAppCallsPath(workerDir);
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as AppCallGate) : undefined;
}
