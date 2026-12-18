import { existsSync } from 'node:fs';
import { isAbsolute, join, normalize } from 'pathslash';
import { getConfigFileName, loadVoidConfig, TYPED_CONFIG_FILE } from './config-loader.ts';
import type { VoidConfig } from './config.ts';
import { isSourceFile } from './project/source-tree.ts';
import { MODULE_EXTENSIONS, SCRIPT_EXTENSIONS } from './shared/file-extensions.ts';

const SOURCE_CONVENTION_DIRECTORIES = [
  'routes',
  'pages',
  'middleware',
  'crons',
  'queues',
  'email',
  'db',
] as const;

const AUTH_CONFIG_FILES = MODULE_EXTENSIONS.map((ext) => `auth.${ext}`);
const ENV_CONFIG_FILES = SCRIPT_EXTENSIONS.map((ext) => `env.${ext}`);

const WORKER_EXPORT_FILES = SCRIPT_EXTENSIONS.map((ext) => `worker.exports.${ext}`);

const SOURCE_CONVENTIONS = new Set<string>([
  ...SOURCE_CONVENTION_DIRECTORIES,
  ...AUTH_CONFIG_FILES,
  ...ENV_CONFIG_FILES,
  ...WORKER_EXPORT_FILES,
]);

export type ProjectPaths = {
  root: string;
  sourceDir: string;
  sourceRoot: string;
  routesDir: string;
  middlewareDir: string;
  cronsDir: string;
  queuesDir: string;
  emailDir: string;
  pagesDir: string;
  dbDir: string;
  migrationsDir: string;
  schemaFile: string;
  schemaDir: string;
  ssrDir: string;
  sourceRelative: (path: string) => string;
  authConfigCandidates: ReadonlyArray<string>;
  envFileCandidates: ReadonlyArray<string>;
  workerExportCandidates: ReadonlyArray<string>;
  workerExports: string | undefined;
};

export function validateSourceDir(value: string, configFile: string = TYPED_CONFIG_FILE): string {
  if (value.trim() !== value || value.length === 0) {
    throw new Error(`config: "sourceDir" in ${configFile} must be a non-empty relative directory.`);
  }
  if (
    value === '.' ||
    value === '..' ||
    value.startsWith('../') ||
    value.includes('/../') ||
    value.endsWith('/..') ||
    isAbsolute(value)
  ) {
    throw new Error(
      `config: "sourceDir" path '${value}' in ${configFile} must be a relative directory.`,
    );
  }
  const normalized = normalize(value).replace(/\/+$/, '');
  if (normalized === '' || normalized === '.') {
    throw new Error(
      `config: "sourceDir" path '${value}' in ${configFile} must be a relative directory.`,
    );
  }
  return normalized;
}

function getSourceDir(root: string, config?: VoidConfig): string {
  return config?.sourceDir ? validateSourceDir(config.sourceDir, getConfigFileName(root)) : '';
}

export function resolveProjectPaths(root: string, config?: VoidConfig): ProjectPaths {
  const sourceDir = getSourceDir(root, config);
  const sourceRoot = sourceDir ? join(root, sourceDir) : root;
  const sourceRelative = (path: string) => (sourceDir ? `${sourceDir}/${path}` : path);

  const envFileCandidates = sourceDir
    ? ENV_CONFIG_FILES.map((file) => join(sourceRoot, file))
    : [
        ...ENV_CONFIG_FILES.map((file) => join(root, file)),
        ...ENV_CONFIG_FILES.map((file) => join(root, 'src', file)),
      ];

  return {
    root,
    sourceDir,
    sourceRoot,
    routesDir: join(sourceRoot, 'routes'),
    workerExportCandidates: WORKER_EXPORT_FILES.map((file) => join(sourceRoot, file)),
    get workerExports() {
      const files = this.workerExportCandidates.filter(isSourceFile);
      if (files.length > 1) {
        throw new Error('Use one worker.exports file. Found ' + files.join(', '));
      }
      return files[0];
    },
    middlewareDir: join(sourceRoot, 'middleware'),
    cronsDir: join(sourceRoot, 'crons'),
    queuesDir: join(sourceRoot, 'queues'),
    emailDir: join(sourceRoot, 'email'),
    pagesDir: join(sourceRoot, 'pages'),
    dbDir: join(sourceRoot, 'db'),
    migrationsDir: join(sourceRoot, 'db', 'migrations'),
    schemaFile: join(sourceRoot, 'db', 'schema.ts'),
    schemaDir: join(sourceRoot, 'db', 'schema'),
    ssrDir: sourceDir ? sourceRoot : join(root, 'src'),
    sourceRelative,
    authConfigCandidates: AUTH_CONFIG_FILES.map((file) => join(sourceRoot, file)),
    envFileCandidates,
  };
}

export function readProjectPaths(root: string): ProjectPaths {
  return resolveProjectPaths(root, readSourceDirConfig(root));
}

function readSourceDirConfig(root: string): Pick<VoidConfig, 'sourceDir'> {
  const config = loadVoidConfig(root)?.value;
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    return {};
  }

  const sourceDir = (config as Record<string, unknown>).sourceDir;
  return typeof sourceDir === 'string' ? { sourceDir } : {};
}

export function resolvePagesDir(root: string = process.cwd()): string {
  return readProjectPaths(root).pagesDir;
}

export function assertNoRootSourceConventionConflicts(paths: ProjectPaths): void {
  if (!paths.sourceDir) {
    return;
  }
  const conflicts = Array.from(SOURCE_CONVENTIONS).filter(
    (convention) =>
      existsSync(join(paths.root, convention)) && existsSync(join(paths.sourceRoot, convention)),
  );
  if (conflicts.length === 0) {
    return;
  }
  throw new Error(
    `sourceDir: ${getConfigFileName(paths.root)} sets "sourceDir": "${paths.sourceDir}", but convention path(s) also exist at the project root: ${conflicts.join(', ')}. Move them under "${paths.sourceDir}" or remove the root copy.`,
  );
}
