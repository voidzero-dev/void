import { existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, relative } from 'pathslash';
import { analyzeApplicationBindings } from '../application-analysis.ts';
import { analyzeApplication } from '../application-routing.ts';
import { loadVoidAuthConfig, projectAuthConfigImporter } from '../auth/config.ts';
import {
  getDatabaseAuthDateType,
  getDatabaseCasing,
  getDatabaseDialect,
  readConfig,
} from '../config.ts';
import type { VoidConfig } from '../config.ts';
import { discoverSchema } from '../drizzle/discover.ts';
import { readProjectPaths } from '../project-paths.ts';
import { loadLocalEnv } from '../shared/env.ts';
import { generateAppNameTypes } from './app-name-types.ts';
import { generateAuthTypes, syncAuthTypesFile } from './auth-types.ts';
import { generateBindingTypes } from './binding-types.ts';
import { generateDbDts } from './db-types.ts';
import { findEnvFileForPaths, generateEnvTypes } from './env-types.ts';
import {
  AUTH_SCHEMA_FILE,
  ensureDrizzleSchemaAliases,
  ensureProjectTsconfig,
  syncAuthTypesInProjectTsconfig,
} from './project-tsconfig.ts';
import { generateQueueTypes } from './queue-types.ts';
import { generateRouteTypes } from './route-types.ts';
import { writeFileIfChanged } from './write-if-changed.ts';

export type PrepareProjectResult = {
  written: Array<string>;
  removed: Array<string>;
};

function writeGeneratedFile(
  outDir: string,
  fileName: string,
  content: string,
  written: Array<string>,
): void {
  if (writeFileIfChanged(join(outDir, fileName), content)) {
    written.push(join('.void', fileName));
  }
}

function removeGeneratedFile(outDir: string, fileName: string, removed: Array<string>): void {
  const filePath = join(outDir, fileName);
  if (!existsSync(filePath)) {
    return;
  }
  rmSync(filePath, { force: true });
  removed.push(join('.void', fileName));
}

async function generateProjectAuthSchema(
  root: string,
  config: VoidConfig,
  authConfigPath: string | null,
): Promise<string> {
  const { generateVoidAuthDrizzleSchema } = await import('../auth/drizzle.ts');
  const authRuntime = {
    dialect: getDatabaseDialect(config),
    authDateType: getDatabaseAuthDateType(config),
    providers: config.auth?.providers ?? null,
    userConfig: await loadVoidAuthConfig(authConfigPath, projectAuthConfigImporter(root)).catch(
      (cause: unknown) => {
        throw new Error(
          `${relative(root, authConfigPath ?? root)} failed to load: ${cause instanceof Error ? cause.message : String(cause)}\nVoid runs it to find the auth tables. If it needs a variable, set that where you run this command, also in CI.`,
          { cause },
        );
      },
    ),
  };
  const env = { ...loadLocalEnv(root), ...process.env };
  return generateVoidAuthDrizzleSchema(authRuntime, env);
}

/**
 * The generated auth tables that a deploy has. An app that uses auth only in `.dev.ts` routes
 * deploys without them, although the dev server generated them.
 */
export function findDeployedAuthSchemas(root: string): Array<string> | undefined {
  const schemaPath = join(root, '.void', AUTH_SCHEMA_FILE);
  return existsSync(schemaPath) && isAuthDeployed(root) ? [schemaPath] : undefined;
}

function isAuthDeployed(root: string): boolean {
  return analyzeApplicationBindings(root, { config: readConfig(root), environment: 'prod' })
    .authEnabled;
}

/** What drizzle-kit needs to read the schema of a deploy. Keeps the files of a dev server. */
export async function prepareDeployedSchemas(root: string): Promise<void> {
  if (isAuthDeployed(root)) {
    await prepareAdditionalAuthSchemas(root);
    return;
  }
  const paths = readProjectPaths(root);
  ensureDrizzleSchemaAliases(root, paths, discoverSchema(root, paths) !== null);
}

/** Drizzle Kit needs the auth tables and schema aliases, even when a framework owns the routes. */
export async function prepareAdditionalAuthSchemas(
  root: string,
): Promise<Array<string> | undefined> {
  const config = readConfig(root);
  const { paths, authConfigPath, authEnabled } = analyzeApplicationBindings(root, { config });
  const outDir = join(root, '.void');
  const schemaPath = join(outDir, AUTH_SCHEMA_FILE);
  // Vite resolves the project's tsconfig chain while evaluating auth.ts.
  ensureDrizzleSchemaAliases(root, paths, discoverSchema(root, paths) !== null);
  if (authEnabled) {
    writeFileIfChanged(schemaPath, await generateProjectAuthSchema(root, config, authConfigPath));
  } else {
    rmSync(schemaPath, { force: true });
    rmSync(join(outDir, 'better-auth-db.ts'), { force: true });
  }
  syncAuthTypesFile(authConfigPath, outDir);
  syncAuthTypesInProjectTsconfig(root);
  return authEnabled ? [schemaPath] : undefined;
}

export async function prepareProject(root: string): Promise<PrepareProjectResult> {
  const config = readConfig(root);
  const analysis = await analyzeApplication(root, { config });
  const { paths, authConfigPath, authEnabled, dialect, scan } = analysis;
  const outDir = join(root, '.void');
  const written: Array<string> = [];
  const removed: Array<string> = [];

  const bindingTypes = generateBindingTypes(
    config,
    analysis.workflows,
    analysis.bindings.needsFlags,
  );
  if (bindingTypes) {
    writeGeneratedFile(outDir, 'bindings.d.ts', bindingTypes, written);
  } else {
    removeGeneratedFile(outDir, 'bindings.d.ts', removed);
  }

  const appNameTypes = generateAppNameTypes(config);
  if (appNameTypes) {
    writeGeneratedFile(outDir, 'app-names.d.ts', appNameTypes, written);
  } else {
    removeGeneratedFile(outDir, 'app-names.d.ts', removed);
  }

  const envFile = findEnvFileForPaths(root, paths);
  if (envFile) {
    const { dts } = generateEnvTypes(envFile, outDir);
    writeGeneratedFile(outDir, 'env.d.ts', dts, written);
  } else {
    removeGeneratedFile(outDir, 'env.d.ts', removed);
  }

  if (authConfigPath) {
    const { dts } = generateAuthTypes(authConfigPath, outDir);
    writeGeneratedFile(outDir, 'auth.d.ts', dts, written);
  } else {
    removeGeneratedFile(outDir, 'auth.d.ts', removed);
  }

  const hasRouteTypes =
    scan.routes.length > 0 || (scan.websockets?.length ?? 0) > 0 || scan.pages.pages.length > 0;
  if (hasRouteTypes) {
    const { dts } = generateRouteTypes(scan, paths.routesDir, outDir, paths.pagesDir, {
      typedRoutes: config.routing?.typedRoutes,
      rewrites: config.routing?.rewrites,
    });
    writeGeneratedFile(outDir, 'routes.d.ts', dts, written);
  } else {
    removeGeneratedFile(outDir, 'routes.d.ts', removed);
  }

  // .void/tsconfig.json lists queues.d.ts whenever the queues directory exists,
  // so write it then, even with no queue files.
  if (existsSync(paths.queuesDir)) {
    const dts = generateQueueTypes(scan.queues, paths.queuesDir, outDir);
    writeGeneratedFile(outDir, 'queues.d.ts', dts, written);
  } else {
    removeGeneratedFile(outDir, 'queues.d.ts', removed);
  }

  const schema = discoverSchema(root, paths);
  // Matches the Vite plugin, which serves its own `void/db` for `database.casing`.
  const hasDbRuntime =
    (schema !== null && schema !== undefined) ||
    authEnabled ||
    getDatabaseCasing(config) !== undefined;
  if (hasDbRuntime) {
    if (generateDbDts(outDir, schema, dialect)) {
      written.push(join('.void', 'db.d.ts'));
    }
  } else {
    removeGeneratedFile(outDir, 'db.d.ts', removed);
  }

  // Vite follows the project's tsconfig extends chain when loading auth.ts.
  let tsconfigChanged = ensureProjectTsconfig(
    root,
    hasRouteTypes,
    hasDbRuntime,
    schema !== null && schema !== undefined,
    { paths },
  );

  if (authEnabled) {
    const schemaPath = join(outDir, AUTH_SCHEMA_FILE);
    const { generateVoidAuthDatabaseModule } = await import('../auth/drizzle.ts');
    const databasePath = join(outDir, 'better-auth-db.ts');
    const drizzleAdapterPath = fileURLToPath(import.meta.resolve('better-auth/adapters/drizzle'));

    if (
      writeFileIfChanged(schemaPath, await generateProjectAuthSchema(root, config, authConfigPath))
    ) {
      written.push(join('.void', 'better-auth-schema.ts'));
    }
    if (
      writeFileIfChanged(
        databasePath,
        generateVoidAuthDatabaseModule({
          dialect,
          schemaImportPath: schemaPath,
          drizzleAdapterPath,
        }),
      )
    ) {
      written.push(join('.void', 'better-auth-db.ts'));
    }
  } else {
    removeGeneratedFile(outDir, 'better-auth-schema.ts', removed);
    removeGeneratedFile(outDir, 'better-auth-db.ts', removed);
  }

  // The auth schema is generated after the first tsconfig write, so refresh the
  // @auth-schema path and auth.d.ts entry once the auth files are settled.
  if (syncAuthTypesInProjectTsconfig(root)) {
    tsconfigChanged = true;
  }
  if (tsconfigChanged) {
    written.push(join('.void', 'tsconfig.json'));
  }

  return { written, removed };
}
