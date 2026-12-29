import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'pathslash';
import { readProjectPaths } from '../project-paths.ts';
import type { ProjectPaths } from '../project-paths.ts';
import { writeFileIfChanged } from './write-if-changed.ts';

/** The import name of the auth tables Void generates, as `@schema` is the app's own tables. */
export const AUTH_SCHEMA_ID = '@auth-schema';
/** The generated auth tables in .void/, written by the routing plugin while auth is on. */
export const AUTH_SCHEMA_FILE = 'better-auth-schema.ts';

export type ProjectTsconfigOptions = {
  redirectDbModule?: boolean;
  paths?: ProjectPaths;
};

export type ProjectTsconfig = {
  files: Array<string>;
  compilerOptions?: {
    paths?: Record<string, Array<string>>;
  };
};

function schemaAliases(outDir: string, paths: ProjectPaths) {
  const schemaDir = relative(outDir, paths.schemaDir);
  const isDir = existsSync(paths.schemaDir) && !existsSync(paths.schemaFile);
  const schemaFile = isDir ? `${schemaDir}/index.ts` : relative(outDir, paths.schemaFile);
  return { '@schema': [schemaFile], '@schema/*': [`${schemaDir}/*`] };
}

/** Update only the aliases needed to load Drizzle schemas. The app's tsconfig may extend this file. */
export function ensureDrizzleSchemaAliases(
  root: string,
  paths: ProjectPaths,
  hasSchema: boolean,
): void {
  const outDir = join(root, '.void');
  const tsconfigPath = join(outDir, 'tsconfig.json');
  const tsconfig: ProjectTsconfig = existsSync(tsconfigPath)
    ? (JSON.parse(readFileSync(tsconfigPath, 'utf8')) as ProjectTsconfig)
    : { files: [] };
  if (hasSchema) {
    const compilerOptions = (tsconfig.compilerOptions ??= {});
    Object.assign((compilerOptions.paths ??= {}), schemaAliases(outDir, paths));
  } else {
    delete tsconfig.compilerOptions?.paths?.['@schema'];
    delete tsconfig.compilerOptions?.paths?.['@schema/*'];
  }
  syncAuthSchemaPath(tsconfig, outDir);
  writeFileIfChanged(tsconfigPath, JSON.stringify(tsconfig, null, 2) + '\n');
}

/**
 * Build the generated .void/tsconfig.json contents. Lists the generated
 * declaration files so TypeScript discovers them via the `files` field
 * (which is inherited by `extends`, unlike `include`).
 *
 * @param hasRouteTypes - When true, include routes.d.ts. When omitted,
 *   auto-detect by checking for a routes/ directory.
 * @param hasDb - When true, include db.d.ts and redirect `void/db` to it.
 * @param hasSchema - When true, configure `@schema` paths for the user's
 *   Drizzle schema.
 */
export function createProjectTsconfig(
  root: string,
  hasRouteTypes?: boolean,
  hasDb?: boolean,
  hasSchema?: boolean,
  options: ProjectTsconfigOptions = {},
): ProjectTsconfig {
  const pathsConfig = options.paths ?? readProjectPaths(root);
  const outDir = join(root, '.void');
  const includeRoutes = hasRouteTypes ?? existsSync(pathsConfig.routesDir);
  const includeQueues = existsSync(pathsConfig.queuesDir);
  const includeMd = existsSync(join(outDir, 'md.d.ts'));
  const includeEnv = existsSync(join(outDir, 'env.d.ts'));
  const includeAuth = existsSync(join(outDir, 'auth.d.ts'));
  const includeBindings = existsSync(join(outDir, 'bindings.d.ts'));
  const includeAppNames = existsSync(join(outDir, 'app-names.d.ts'));
  const files = [
    ...(includeRoutes ? ['routes.d.ts'] : []),
    ...(hasDb ? ['db.d.ts'] : []),
    ...(includeQueues ? ['queues.d.ts'] : []),
    ...(includeMd ? ['md.d.ts'] : []),
    ...(includeEnv ? ['env.d.ts'] : []),
    ...(includeAuth ? ['auth.d.ts'] : []),
    ...(includeBindings ? ['bindings.d.ts'] : []),
    ...(includeAppNames ? ['app-names.d.ts'] : []),
  ];

  const tsconfig: ProjectTsconfig = { files };

  if (hasDb) {
    const paths: Record<string, Array<string>> = {};

    if (options.redirectDbModule !== false) {
      // moduleResolution "bundler" ignores ambient declarations when a specifier resolves to a
      // package file, so void/db, void/routes, void/queues and @void/md/pages map to .void/*.d.ts.
      paths['void/db'] = ['./db.d.ts'];
    }

    if (hasSchema) {
      Object.assign(paths, schemaAliases(outDir, pathsConfig));
    }

    tsconfig.compilerOptions = { paths };
  }

  if (includeRoutes) {
    const compilerOptions = (tsconfig.compilerOptions ??= {});
    const paths = (compilerOptions.paths ??= {});
    paths['void/routes'] = ['./routes.d.ts'];
  }

  if (includeQueues) {
    const compilerOptions = (tsconfig.compilerOptions ??= {});
    const paths = (compilerOptions.paths ??= {});
    paths['void/queues'] = ['./queues.d.ts'];
  }

  if (includeMd) {
    const compilerOptions = (tsconfig.compilerOptions ??= {});
    const paths = (compilerOptions.paths ??= {});
    paths['@void/md/pages'] = ['./md.d.ts'];
  }

  syncAuthSchemaPath(tsconfig, outDir);

  return tsconfig;
}

/**
 * Ensure .void/tsconfig.json exists so the user's root tsconfig can extend it.
 */
export function ensureProjectTsconfig(
  root: string,
  hasRouteTypes?: boolean,
  hasDb?: boolean,
  hasSchema?: boolean,
  options: ProjectTsconfigOptions = {},
): boolean {
  const tsconfig = createProjectTsconfig(root, hasRouteTypes, hasDb, hasSchema, options);
  return writeFileIfChanged(
    join(root, '.void', 'tsconfig.json'),
    JSON.stringify(tsconfig, null, 2) + '\n',
  );
}

/**
 * Add or drop `auth.d.ts` and the `@auth-schema` path in an existing .void/tsconfig.json
 * to match whether `.void/auth.d.ts` and `.void/better-auth-schema.ts` exist, keeping every
 * other entry as written. The dev/build routing plugin uses this after it writes or removes
 * the auth files, so it does not
 * recompute the routes/db choices the Drizzle plugin or `void prepare` made.
 * A missing or unreadable tsconfig is left for those writers to create.
 */
export function syncAuthTypesInProjectTsconfig(root: string): boolean {
  return syncTypeInProjectTsconfig(root, 'auth.d.ts');
}

export function syncTypeInProjectTsconfig(
  root: string,
  declaration: 'auth.d.ts' | 'bindings.d.ts' | 'app-names.d.ts',
): boolean {
  const outDir = join(root, '.void');
  const tsconfigPath = join(outDir, 'tsconfig.json');
  let tsconfig: ProjectTsconfig;
  try {
    tsconfig = JSON.parse(readFileSync(tsconfigPath, 'utf8')) as ProjectTsconfig;
  } catch {
    return false;
  }
  const files = Array.isArray(tsconfig.files) ? tsconfig.files : [];
  const hasDeclaration = files.includes(declaration);
  const declarationExists = existsSync(join(outDir, declaration));
  if (declarationExists && !hasDeclaration) {
    tsconfig.files = [...files, declaration];
  } else if (!declarationExists && hasDeclaration) {
    tsconfig.files = files.filter((file) => file !== declaration);
  } else if (!Array.isArray(tsconfig.files)) {
    tsconfig.files = files;
  }
  if (declaration === 'auth.d.ts') {
    syncAuthSchemaPath(tsconfig, outDir);
  }
  return writeFileIfChanged(tsconfigPath, JSON.stringify(tsconfig, null, 2) + '\n');
}

/**
 * Map `@auth-schema` to .void/better-auth-schema.ts while that file exists, and drop the
 * mapping when it does not. Apps then import the auth tables without `paths` of their own,
 * which would replace every path this file provides.
 */
function syncAuthSchemaPath(tsconfig: ProjectTsconfig, outDir: string): void {
  if (!existsSync(join(outDir, AUTH_SCHEMA_FILE))) {
    delete tsconfig.compilerOptions?.paths?.[AUTH_SCHEMA_ID];
    return;
  }
  const compilerOptions = (tsconfig.compilerOptions ??= {});
  (compilerOptions.paths ??= {})[AUTH_SCHEMA_ID] = [`./${AUTH_SCHEMA_FILE}`];
}
