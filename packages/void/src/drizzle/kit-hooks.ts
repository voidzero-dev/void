import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'pathslash';
import { SQLITE_BUSY_TIMEOUT_MS } from '../migrations/sqlite.ts';

/**
 * Packages drizzle-kit tries before `node:sqlite` when it connects to a SQLite file. Void runs
 * drizzle-kit on `node:sqlite` only, so an app's own copy of one of these (unbuilt, or another
 * version) cannot change how `void db push` and `void db studio` reach the local database.
 */
export const DRIZZLE_KIT_BLOCKED_SQLITE_DRIVERS = [
  '@libsql/client',
  '@tursodatabase/database',
  '@tursodatabase/serverless',
  'better-sqlite3',
  'bun',
] as const;

/** The module drizzle-kit imports as `node:sqlite`, written next to the hooks in `.void/`. */
export const DRIZZLE_KIT_NODE_SQLITE_FILE = 'drizzle-kit-node-sqlite.mjs';
/** The module `node --import` runs before drizzle-kit. */
export const DRIZZLE_KIT_HOOKS_FILE = 'drizzle-kit-hooks.mjs';

// What drizzle-kit imports as `node:sqlite`: the built-in module, with two changes.
//
// - A busy timeout by default. drizzle-kit opens the file without one, so a write would fail at
//   once while the dev server's Miniflare holds the lock.
// - INTEGERs past 2^53 do not throw. drizzle-kit reads rows without `readBigInts`, and node:sqlite
//   then throws ERR_OUT_OF_RANGE, so Studio could not open a table holding a 64-bit id. Each
//   statement reads BigInts; a value in the safe range becomes a number, a larger one stays a
//   BigInt, which Studio's JSON writes as an exact number. A caller that asks for BigInts with
//   `setReadBigInts(true)` gets them unchanged.
const NODE_SQLITE_WRAPPER = `import * as sqlite from "node:sqlite";
export * from "node:sqlite";

const MIN = BigInt(Number.MIN_SAFE_INTEGER);
const MAX = BigInt(Number.MAX_SAFE_INTEGER);

function toValue(value) {
  return typeof value === "bigint" && value >= MIN && value <= MAX ? Number(value) : value;
}

function toRow(row) {
  if (Array.isArray(row)) {
    return row.map(toValue);
  }
  if (row !== null && typeof row === "object") {
    for (const key of Object.keys(row)) {
      row[key] = toValue(row[key]);
    }
  }
  return row;
}

function wrapStatement(statement) {
  const { all, get, iterate, run, setReadBigInts } = statement;
  let bigInts = false;
  setReadBigInts.call(statement, true);
  Object.defineProperties(statement, {
    setReadBigInts: {
      value(enabled) {
        bigInts = Boolean(enabled);
      },
    },
    all: {
      value(...params) {
        const rows = all.apply(statement, params);
        return bigInts ? rows : rows.map(toRow);
      },
    },
    get: {
      value(...params) {
        const row = get.apply(statement, params);
        return bigInts ? row : toRow(row);
      },
    },
    iterate: {
      *value(...params) {
        for (const row of iterate.apply(statement, params)) {
          yield bigInts ? row : toRow(row);
        }
      },
    },
    run: {
      value(...params) {
        const result = run.apply(statement, params);
        return bigInts ? result : toRow(result);
      },
    },
  });
  return statement;
}

export class DatabaseSync extends sqlite.DatabaseSync {
  constructor(path, options) {
    super(path, { timeout: ${SQLITE_BUSY_TIMEOUT_MS}, ...options });
  }

  prepare(...args) {
    return wrapStatement(super.prepare(...args));
  }
}

export default { ...sqlite, DatabaseSync };
`;

// Only imports made from drizzle-kit's own files change.
const HOOKS = `import { registerHooks } from "node:module";
const blocked = new Set(${JSON.stringify(DRIZZLE_KIT_BLOCKED_SQLITE_DRIVERS)});
const wrapper = new URL(${JSON.stringify(`./${DRIZZLE_KIT_NODE_SQLITE_FILE}`)}, import.meta.url).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL ?? "";
    if (parent.includes("/node_modules/drizzle-kit/")) {
      if (specifier === "node:sqlite") {
        return { url: wrapper, shortCircuit: true };
      }
      if (blocked.has(specifier)) {
        const error = new Error("Void runs drizzle-kit on node:sqlite, so it does not load " + specifier + ".");
        error.code = "ERR_MODULE_NOT_FOUND";
        throw error;
      }
    }
    return nextResolve(specifier, context);
  },
});
`;

function writeIfChanged(path: string, content: string): void {
  if (existsSync(path) && readFileSync(path, 'utf8') === content) {
    return;
  }
  // Another `void` process may read the file while this one writes it.
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, content);
  renameSync(temp, path);
}

/**
 * Node.js flags for every drizzle-kit process Void starts in `root`. The hooks are written to
 * `.void/` and passed by file URL, so a failed command's message names a short path instead of
 * the hook source.
 */
export function drizzleKitNodeFlags(root: string): Array<string> {
  const dir = join(root, '.void');
  mkdirSync(dir, { recursive: true });
  writeIfChanged(join(dir, DRIZZLE_KIT_NODE_SQLITE_FILE), NODE_SQLITE_WRAPPER);
  const hooks = join(dir, DRIZZLE_KIT_HOOKS_FILE);
  writeIfChanged(hooks, HOOKS);
  return ['--import', pathToFileURL(hooks).href];
}
