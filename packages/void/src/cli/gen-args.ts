import type { CliInput } from './cli-command.ts';
import { parseCliArgs } from './cli-run.ts';
import { voidCommand } from './commands.ts';
import { GENERATED_MODEL_COLUMNS } from './model-columns.ts';
import type { SubcommandDef } from './subcommand-prompt.ts';

/** Only for cli-legacy.ts, which no longer routes `gen`. Deleted with it. */
export const genSubcommands: Array<SubcommandDef> = [];

export type GenArgs =
  | {
      subcommand: 'model';
      name: string;
      columns: Array<{ name: string; type: string; nullable: boolean }>;
    }
  | { subcommand: 'migration'; name: string }
  | { subcommand: 'route'; path: string; methods: Array<string> }
  | { subcommand: 'middleware'; name: string }
  | { subcommand: 'ssr'; framework?: 'react' | 'vue' | 'svelte' | 'solid' }
  | { subcommand: 'cron'; name: string }
  | { subcommand: 'queue'; name: string };

const COLUMN_TYPES = new Set(['string', 'text', 'datetime', 'integer', 'boolean', 'real', 'blob']);
const GENERATED_MODEL_COLUMN_NAMES = new Set<string>(
  Object.values(GENERATED_MODEL_COLUMNS).flatMap(({ propertyName, columnName }) => [
    propertyName,
    columnName,
  ]),
);

const VALID_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

// *_HYPHENS variant also allows hyphens (cron/queue/middleware).
const NAME_RE = /^[a-z_][a-z0-9_]*$/;
const NAME_WITH_HYPHENS_RE = /^[a-z_][a-z0-9_-]*$/;

function toModelArgs(name: string, columnSpecs: Array<string>): GenArgs {
  if (!NAME_RE.test(name)) {
    throw new Error(
      'gen: Model name must be lowercase alphanumeric with underscores and no leading digits.',
    );
  }
  if (name.startsWith('_')) {
    throw new Error(
      `gen: Model name '${name}' starts with '_', which Void skips in route paths. Use a name starting with a letter.`,
    );
  }

  const columns: Array<{ name: string; type: string; nullable: boolean }> = [];
  const usedNames = new Set<string>();
  for (const col of columnSpecs) {
    const match = col.match(/^([a-z_][a-z0-9_]*):([a-z]+)(\?)?$/);
    if (!match) {
      throw new Error(`gen: Invalid column format '${col}'. Use name:type or name:type?.`);
    }
    const [, colName, colType, nullable] = match;
    if (!COLUMN_TYPES.has(colType)) {
      throw new Error(
        `gen: Unknown column type '${colType}'. Use one of: ${[...COLUMN_TYPES].join(', ')}.`,
      );
    }
    if (GENERATED_MODEL_COLUMN_NAMES.has(colName)) {
      throw new Error(`gen: Void adds '${colName}' automatically. Remove '${col}'.`);
    }
    if (usedNames.has(colName)) {
      throw new Error(`gen: Column '${colName}' was specified more than once.`);
    }
    usedNames.add(colName);
    columns.push({ name: colName, type: colType, nullable: !!nullable });
  }

  return { subcommand: 'model', name, columns };
}

function toRouteArgs(routePath: string, methodList: string | undefined): GenArgs {
  let methods = ['get'];
  if (methodList !== undefined) {
    methods = methodList.split(',').map((m) => m.trim().toLowerCase());
    for (const m of methods) {
      if (!VALID_METHODS.has(m)) {
        throw new Error(
          `gen: Unknown HTTP method '${m}'. Use one of: ${[...VALID_METHODS].join(', ')}.`,
        );
      }
    }
    methods = [...new Set(methods)];
  }

  // Strip leading slashes
  const cleanPath = routePath.replace(/^\/+/, '');
  return { subcommand: 'route', path: cleanPath, methods };
}

const FRAMEWORKS = ['react', 'vue', 'svelte', 'solid'] as const;

export function toGenArgs(input: CliInput): GenArgs {
  const subcommand = input.path[1] as GenArgs['subcommand'];
  const name = input.args.name as string;
  switch (subcommand) {
    case 'model':
      return toModelArgs(name, input.args.columns as Array<string>);
    case 'migration':
      if (!NAME_RE.test(name)) {
        throw new Error(
          'gen: Migration name must be lowercase alphanumeric with underscores and no leading digits.',
        );
      }
      return { subcommand, name };
    case 'route':
      return toRouteArgs(input.args.path as string, input.values.methods as string | undefined);
    case 'ssr': {
      const frameworks = FRAMEWORKS.filter((framework) => input.values[framework]);
      if (frameworks.length > 1) {
        throw new Error('gen: Specify only one framework flag.');
      }
      return { subcommand, framework: frameworks[0] };
    }
    default: {
      // middleware, cron and queue names may contain hyphens.
      if (!NAME_WITH_HYPHENS_RE.test(name)) {
        const label = `${subcommand[0].toUpperCase()}${subcommand.slice(1)}`;
        throw new Error(
          `gen: ${label} name must be lowercase alphanumeric with underscores or hyphens and no leading digits.`,
        );
      }
      return { subcommand, name };
    }
  }
}

/** Parses the arguments after `void gen`, as tests do. */
export function parseGenArgs(args: ReadonlyArray<string>): GenArgs {
  return toGenArgs(parseCliArgs(voidCommand, ['gen', ...args]));
}
