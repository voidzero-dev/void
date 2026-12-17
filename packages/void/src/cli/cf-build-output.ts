import { randomBytes } from 'node:crypto';
import {
  cpSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import {
  getWorkerBundleDir,
  getWorkerAssetsDir,
  getWorkerConfigPath,
  getRootConfigPath,
  normalizeDirectoryName,
  readBuildOutput,
  writeAssets,
  writeContainerConfig,
  writeRootConfig,
  writeWorkerConfig,
} from '@cloudflare/build-output-utils';
import { BuildOutputContainerConfigSchema } from '@cloudflare/config';
import type { ModuleType } from '@cloudflare/config';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'pathslash';
import type { Plugin } from 'vite';
import { cloudflareAssetIgnore, isPrivateProjectFile } from '../shared/cloudflare-asset-ignore.ts';
import { codeUpdateStrategy, migrateBuiltWranglerConfig, record } from './cf-config-migrate.ts';
import { buildContainerImage } from './container-image.ts';
import { readGeneratedWranglerConfigFile } from './generated-wrangler-config.ts';
import { WORKER_CONDITIONS } from './worker-conditions.ts';

export interface CfBuildOutput {
  directory: string;
  assetsDirectory?: string;
  forwardAssetRedirects?: boolean;
  codeUpdateStrategy?: ReturnType<typeof codeUpdateStrategy>;
  verifySettings?: () => Promise<void>;
  activeSecrets?: {
    versionId: string;
    bindings: ReadonlyArray<{ name: string; type: 'secret_text' | 'secret_key' }>;
  };
  dispose(this: void): Promise<void>;
}

// Match the additional modules emitted by the Cloudflare Vite plugin. A complete
// manifest keeps cf from treating text, binary, and Wasm imports as JavaScript.
const moduleTypes = new Map<string, ModuleType>([
  ['.js', 'esm'],
  ['.mjs', 'esm'],
  ['.cjs', 'cjs'],
  ['.wasm', 'wasm'],
  ['.bin', 'data'],
  ['.woff', 'data'],
  ['.woff2', 'data'],
  ['.ttf', 'data'],
  ['.otf', 'data'],
  ['.eot', 'data'],
  ['.txt', 'text'],
  ['.html', 'text'],
  ['.sql', 'text'],
  ['.json', 'json'],
  ['.map', 'sourcemap'],
]);

/** Whether `path` resolves strictly inside `directory`. */
function isInside(directory: string, path: string): boolean {
  const child = relative(directory, path);
  return child !== '' && child !== '..' && !child.startsWith('../') && !isAbsolute(child);
}

/** Asset copies follow symlinks, so a link may not reach outside the asset directory. */
function assertAssetSymlinksInside(directory: string): void {
  const realDirectory = realpathSync(directory);
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (
      entry.isSymbolicLink() &&
      !isInside(realDirectory, realpathSync(join(entry.parentPath, entry.name)))
    ) {
      throw new Error('The Worker assets contain a symlink outside the asset directory.');
    }
  }
}

function copyBundle(source: string, destination: string) {
  const modules: Record<string, { type: ModuleType }> = {};
  for (const entry of readdirSync(source, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() && !entry.isSymbolicLink()) {
      continue;
    }
    const absolute = join(entry.parentPath, entry.name);
    if (entry.isSymbolicLink() && !isInside(realpathSync(source), realpathSync(absolute))) {
      throw new Error('The built Worker contains a symlink outside its output directory.');
    }
    const name = relative(source, absolute);
    if (
      name === 'wrangler.json' ||
      name === '.dev.vars' ||
      name === join('.vite', 'manifest.json') ||
      // Vite extracts side-effect CSS imports into the Worker output, but they
      // are static build assets rather than Worker modules. Wrangler's module
      // rules do not upload CSS, and a complete cf manifest must omit it too.
      name.endsWith('.css') ||
      name.endsWith('.css.map')
    ) {
      continue;
    }
    const type = moduleTypes.get(extname(entry.name).toLowerCase());
    if (!type) {
      throw new Error(
        `The built Worker contains an unsupported module ${JSON.stringify(name)}. Emit public assets into the client output or configure the plugin that produced this file to run only in the client environment.`,
      );
    }

    const destinationPath = join(destination, name);
    mkdirSync(dirname(destinationPath), { recursive: true });
    if (entry.isSymbolicLink()) {
      copyFileSync(realpathSync(absolute), destinationPath);
    } else {
      cpSync(absolute, destinationPath);
    }
    modules[name] = { type };
  }
  return modules;
}

function stagePackageContext(directory: string, projectRoot: string): void {
  const root = resolve(projectRoot);
  const manifest = join(root, 'package.json');
  if (!existsSync(manifest)) {
    return;
  }
  // cf reads package.json and resolves installed versions from its working directory.
  // Keep both outside the Worker bundle and assets so they are never uploaded as files.
  copyFileSync(manifest, join(directory, 'package.json'));
  for (let parent = root; ; parent = dirname(parent)) {
    const modules = join(parent, 'node_modules');
    if (existsSync(modules)) {
      symlinkSync(
        modules,
        join(directory, 'node_modules'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      break;
    }
    if (parent === dirname(parent)) {
      break;
    }
  }
}

/** Create a disposable cf Build Output tree from an existing Cloudflare Worker build. */
export async function prepareCfBuildOutput(
  workerDirectory: string,
  accountId?: string,
  mode?: string,
  projectRoot: string = workerDirectory,
  /** Mark the output as a Preview build, which `cf previews deploy` requires. */
  options: { isPreview?: boolean } = {},
): Promise<CfBuildOutput | null> {
  const source = resolve(workerDirectory);
  const hasNativeOutput = existsSync(getRootConfigPath(source));
  // Ask the version-aware reader before falling back to a Wrangler build. Old
  // native artifacts need a rebuild, even if a dist/ssr copy is still present.
  if (!hasNativeOutput && existsSync(join(source, '.cloudflare/output'))) {
    await readBuildOutput(source);
  }
  if (hasNativeOutput) {
    const deferredContainers = join(dirname(getRootConfigPath(source)), 'void-containers.json');
    if (existsSync(deferredContainers)) {
      const built = await readBuildOutput(source);
      if (
        (accountId !== undefined &&
          built.rootConfig.settings?.accountId !== undefined &&
          accountId !== built.rootConfig.settings?.accountId) ||
        (mode !== undefined && mode !== built.rootConfig.buildContext.mode)
      ) {
        return null;
      }
      const metadata = record(JSON.parse(readFileSync(deferredContainers, 'utf8')));
      const path = metadata?.workerDirectory;
      if (
        typeof path !== 'string' ||
        isAbsolute(path) ||
        path.includes('\\') ||
        path.includes(':') ||
        !isInside(source, resolve(source, path)) ||
        resolve(source, path) === source
      ) {
        throw new Error('Invalid Void Container build output directory.');
      }
      const directory = realpathSync(resolve(source, path));
      const canonicalRoot = realpathSync(source);
      if (directory === canonicalRoot || !isInside(canonicalRoot, directory)) {
        throw new Error('Void Container output must stay inside the project.');
      }
      const prepared = await prepareCfBuildOutput(
        directory,
        accountId,
        mode ?? built.rootConfig.buildContext.mode,
        projectRoot,
      );
      if (!prepared) {
        return null;
      }
      let native: CfBuildOutput | null = null;
      try {
        // Stage native Workers through the same manifest/path validation as
        // ordinary native output before combining them with deferred Containers.
        native = await prepareNativeBuildOutput(source, accountId, mode, projectRoot);
        if (!native) {
          await prepared.dispose();
          return null;
        }
        const staged = await readBuildOutput(native.directory);
        // Container preparation replaces only the entry Worker. Auxiliary Workers
        // remain part of the native build and must travel with the final upload.
        for (const [name, worker] of Object.entries(staged.workers)) {
          if (name !== 'default') {
            cpSync(
              dirname(worker.configPath),
              dirname(getWorkerConfigPath(prepared.directory, name)),
              { recursive: true },
            );
          }
        }
        await readBuildOutput(prepared.directory);
        return prepared;
      } catch (error) {
        await prepared.dispose();
        throw error;
      } finally {
        await native?.dispose();
      }
    }
    return prepareNativeBuildOutput(source, accountId, mode, projectRoot);
  }
  if (!existsSync(join(source, 'wrangler.json'))) {
    throw new Error(
      `No Cloudflare Worker build found in ${source}. Rebuild the app and pass the project root that contains .cloudflare/output, or the Worker output directory that contains wrangler.json.`,
    );
  }
  const raw = record(JSON.parse(readFileSync(join(source, 'wrangler.json'), 'utf8')));
  if (!raw) {
    return null;
  }
  if (
    typeof raw.account_id === 'string' &&
    accountId !== undefined &&
    raw.account_id !== accountId
  ) {
    return null;
  }
  const strategy = codeUpdateStrategy(record(record(raw.env)?.production) ?? raw);
  const config = migrateBuiltWranglerConfig(raw);
  if (!config.worker) {
    throw new Error('cf did not produce a Worker configuration.');
  }
  if (typeof raw.main !== 'string' || !raw.main) {
    throw new Error('The built Worker configuration is missing its main entry. Rebuild the app.');
  }
  const entry = raw.main.replaceAll('\\', '/');
  const main = relative(source, resolve(source, entry));
  if (isAbsolute(entry) || /^[a-z]:/i.test(entry) || !isInside(source, resolve(source, entry))) {
    throw new Error('The built Worker main entry must be inside its output directory.');
  }
  if (!existsSync(join(source, main))) {
    throw new Error(
      `The built Worker main entry ${JSON.stringify(main)} is missing. Rebuild the app.`,
    );
  }

  const assetsDirectory = record(raw.assets)?.directory;
  if (assetsDirectory !== undefined && typeof assetsDirectory !== 'string') {
    return null;
  }
  const images: Array<{ dispose(): Promise<void> }> = [];
  const directory = mkdtempSync(join(tmpdir(), 'void-cf-deploy-'));
  const dispose = async () => {
    rmSync(directory, { recursive: true, force: true });
    await Promise.all(images.map((image) => image.dispose()));
  };
  try {
    stagePackageContext(directory, projectRoot);
    const bundle = getWorkerBundleDir(directory);
    mkdirSync(bundle, { recursive: true });
    const modules = copyBundle(source, bundle);
    const configuredAccountId = accountId ?? raw.account_id;
    await writeRootConfig({
      root: directory,
      settings: typeof configuredAccountId === 'string' ? { accountId: configuredAccountId } : {},
      buildContext: { isPreview: options.isPreview === true, mode: mode ?? 'production' },
    });
    await writeWorkerConfig({
      root: directory,
      config: config.worker,
      manifest: { type: 'complete', mainModule: main, modules },
    });
    await stageContainerImages(config.containers, source, directory, images);
    if (typeof assetsDirectory === 'string') {
      const assetPath = resolve(source, assetsDirectory);
      if (!existsSync(assetPath)) {
        await dispose();
        return null;
      }
      assertAssetSymlinksInside(assetPath);
      await writeAssets({
        root: directory,
        sourceDirectory: assetPath,
        filter: (name) => !isPrivateProjectFile(name),
      });
    }
    await readBuildOutput(directory);
    return {
      directory,
      codeUpdateStrategy: strategy,
      ...(typeof assetsDirectory === 'string'
        ? { assetsDirectory: resolve(source, assetsDirectory) }
        : {}),
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

export async function stageContainerImages(
  containers: ReturnType<typeof migrateBuiltWranglerConfig>['containers'],
  source: string,
  directory: string,
  images: Array<{ dispose(): Promise<void> }>,
): Promise<void> {
  for (const container of containers ?? []) {
    let preparedImages:
      | Record<string, { localReference: string } | { reference: string }>
      | undefined;
    if ('images' in container && container.images) {
      preparedImages = {};
      for (const [name, image] of Object.entries(container.images)) {
        if ('dockerfile' in image) {
          const built = await buildContainerImage(
            resolve(source, image.dockerfile),
            image.buildContext ? resolve(source, image.buildContext) : undefined,
          );
          images.push(built);
          preparedImages[name] = { localReference: built.localReference };
        } else {
          preparedImages[name] = image;
        }
      }
    }
    await writeContainerConfig({
      root: directory,
      config: BuildOutputContainerConfigSchema.parse({
        ...container,
        ...(preparedImages ? { images: preparedImages } : {}),
      }),
      directoryName: normalizeDirectoryName(container.name),
    });
  }
}

/** Copy and complete the native artifact without changing the Vite build's inputs or metadata. */
async function prepareNativeBuildOutput(
  source: string,
  accountId?: string,
  mode?: string,
  projectRoot: string = source,
): Promise<CfBuildOutput | null> {
  const built = await readBuildOutput(source);
  if (
    (accountId !== undefined &&
      built.rootConfig.settings?.accountId !== undefined &&
      accountId !== built.rootConfig.settings?.accountId) ||
    (mode !== undefined && mode !== built.rootConfig.buildContext.mode)
  ) {
    return null;
  }
  return stageNativeBuildOutput(built, projectRoot, accountId);
}

export async function stageNativeBuildOutput(
  built: Awaited<ReturnType<typeof readBuildOutput>>,
  projectRoot: string,
  accountId?: string,
): Promise<CfBuildOutput> {
  const directory = mkdtempSync(join(tmpdir(), 'void-cf-native-'));
  const dispose = async () => {
    rmSync(directory, { recursive: true, force: true });
  };
  try {
    stagePackageContext(directory, projectRoot);
    await writeRootConfig({
      root: directory,
      settings: {
        accountId: accountId ?? built.rootConfig.settings?.accountId,
        complianceRegion: built.rootConfig.settings?.complianceRegion,
      },
      buildContext: {
        ...built.rootConfig.buildContext,
        mode: built.rootConfig.buildContext.mode ?? 'production',
      },
      producer: built.rootConfig.producer,
    });
    for (const [name, worker] of Object.entries(built.workers)) {
      if (
        worker.bundleDir &&
        (!worker.config.manifest ||
          worker.config.manifest.modules[worker.config.manifest.mainModule]?.type !== 'esm')
      ) {
        throw new Error('The native Worker build must declare its main ES module.');
      }
      const configPath = getWorkerConfigPath(directory, name);
      mkdirSync(dirname(configPath), { recursive: true });
      writeFileSync(configPath, JSON.stringify(worker.config));
      if (worker.bundleDir && worker.config.manifest) {
        const bundle = getWorkerBundleDir(directory, name);
        for (const module of Object.keys(worker.config.manifest.modules)) {
          const destination = join(bundle, module);
          if (
            // A backslash or a colon (a Windows drive) has no place in a bundle path.
            module.includes('\\') ||
            module.includes(':') ||
            !isInside(bundle, resolve(bundle, module)) ||
            !isInside(worker.bundleDir, resolve(worker.bundleDir, module))
          ) {
            throw new Error('Native Worker modules must stay inside the build bundle.');
          }
          if (!existsSync(join(worker.bundleDir, module))) {
            throw new Error(`Native Worker module ${module} is missing from the build bundle.`);
          }
          mkdirSync(dirname(destination), { recursive: true });
          copyFileSync(join(worker.bundleDir, module), destination);
        }
      }
      if (worker.assetsDir) {
        const assetsDir = worker.assetsDir;
        cpSync(assetsDir, getWorkerAssetsDir(directory, name), {
          recursive: true,
          filter: (source) => {
            const asset = relative(assetsDir, source);
            return asset === '' || !isPrivateProjectFile(asset);
          },
        });
      }
    }
    for (const container of built.containers) {
      await writeContainerConfig({
        root: directory,
        config: container.config,
        directoryName: basename(dirname(container.configPath)),
      });
    }
    await readBuildOutput(directory);
    return {
      directory,
      ...(built.workers.default.assetsDir
        ? { assetsDirectory: built.workers.default.assetsDir }
        : {}),
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

// The additional module rules of the Cloudflare Vite plugin, which does not export them.
// Hook filters need a RegExp; `additionalModulePath` applies the same rules.
const ADDITIONAL_MODULE_FILTER = /\.(?:wasm(?:\?module)?|bin|txt|html|sql)$/;
const ADDITIONAL_MODULE_EXTENSIONS = new Set(['.wasm', '.bin', '.txt', '.html', '.sql']);

/** Keep letters, digits, `.`, `_` and `-`: the name ends up inside a JS import string. */
function safeFileStem(stem: string): string {
  let safe = '';
  for (const char of stem) {
    const code = char.charCodeAt(0);
    const allowed =
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      char === '.' ||
      char === '_' ||
      char === '-';
    safe += allowed ? char : '_';
  }
  return safe || 'module';
}

/** The file behind a resolved id that is uploaded as a Worker module, if it is one. */
function additionalModulePath(id: string): string | undefined {
  const query = id.indexOf('?');
  const path = query === -1 ? id : id.slice(0, query);
  if (query !== -1 && !(id.slice(query) === '?module' && path.endsWith('.wasm'))) {
    return undefined;
  }
  return ADDITIONAL_MODULE_EXTENSIONS.has(extname(path)) ? path : undefined;
}

/**
 * Keep Wasm, data and text imports out of the bundle and emit each file beside it, as
 * `@cloudflare/vite-plugin` does, so `copyBundle` uploads them as Worker modules.
 */
function additionalModulesPlugin(): Plugin {
  // The external id carries a key, not the path: Rolldown escapes ids in the output.
  // The random marker keeps app strings that look like an id from being rewritten.
  const marker = `__VOID_MODULE_${randomBytes(8).toString('hex')}__`;
  const paths: Array<string> = [];
  const keys = new Map<string, number>();
  // Each file keeps its own name and extension. Assets with the same bytes would
  // otherwise be merged, and the extension picks the module type.
  const fileNames = new Map<string, string>();
  const usedFileNames = new Set<string>();
  return {
    name: 'void:additional-modules',
    enforce: 'pre',
    resolveId: {
      filter: { id: [ADDITIONAL_MODULE_FILTER, /^#/] },
      async handler(source, importer, options) {
        const resolved = await this.resolve(source, importer, options);
        const path = resolved ? additionalModulePath(resolved.id) : undefined;
        if (!path) {
          return resolved;
        }
        let key = keys.get(path);
        if (key === undefined) {
          key = paths.push(path) - 1;
          keys.set(path, key);
        }
        return { id: `${marker}${key}${marker}`, external: true };
      },
    },
    renderChunk: {
      filter: { code: marker },
      handler(code, chunk) {
        const emit = (path: string): string => {
          let fileName = fileNames.get(path);
          if (fileName === undefined) {
            const extension = extname(path);
            const stem = safeFileStem(basename(path, extension));
            fileName = stem + extension;
            for (let count = 2; usedFileNames.has(fileName); count++) {
              fileName = `${stem}${count}${extension}`;
            }
            usedFileNames.add(fileName);
            fileNames.set(path, fileName);
            this.emitFile({
              type: 'asset',
              fileName,
              originalFileName: path,
              source: readFileSync(path),
            });
          }
          return fileName;
        };
        let output = '';
        let cursor = 0;
        let start = code.indexOf(marker);
        while (start !== -1) {
          const keyStart = start + marker.length;
          const end = code.indexOf(marker, keyStart);
          if (end === -1) {
            break;
          }
          const keyText = code.slice(keyStart, end);
          const path = keyText === String(Number(keyText)) ? paths[Number(keyText)] : undefined;
          if (path === undefined) {
            start = code.indexOf(marker, keyStart);
            continue;
          }
          const importPath = relative(dirname(chunk.fileName), emit(path));
          output +=
            code.slice(cursor, start) +
            (importPath.startsWith('.') ? importPath : `./${importPath}`);
          cursor = end + marker.length;
          start = code.indexOf(marker, cursor);
        }
        return output + code.slice(cursor);
      },
    },
  };
}

/** Bundle a generated Worker entry with Vite, then hand the result to `prepareCfBuildOutput`. */
async function prepareBundledBuildOutput(options: {
  projectRoot: string;
  entry: string;
  scratchPrefix: string;
  config: Record<string, unknown>;
  assets: Record<string, unknown>;
  accountId: string;
  external?: Array<RegExp>;
  isPreview?: boolean;
}): Promise<CfBuildOutput | null> {
  const scratch = mkdtempSync(join(tmpdir(), options.scratchPrefix));
  try {
    const { build } = await import('vite');
    const result = await build({
      configFile: false,
      root: options.projectRoot,
      publicDir: false,
      // `.env` is local-only. The framework build drops its client values, but modules it left
      // as imports (an installed `void/env` in a SvelteKit D1 app) are compiled here, and Vite
      // would fill their `import.meta.env` from the project's `.env`. Shell values still apply.
      envDir: false,
      logLevel: 'error',
      plugins: [additionalModulesPlugin()],
      // Like @cloudflare/vite-plugin: Worker conditions plus the build mode. A deploy
      // bundle is always a production build, whatever NODE_ENV says.
      resolve: { conditions: [...WORKER_CONDITIONS, 'production'] },
      build: {
        outDir: scratch,
        emptyOutDir: true,
        lib: { entry: options.entry, formats: ['es'], fileName: 'index' },
        ...(options.external ? { rollupOptions: { external: options.external } } : {}),
        target: 'es2022',
      },
    });
    // Library mode returns one bundle per format; we only build ES modules.
    const entry =
      Array.isArray(result) &&
      result[0]?.output.find((file) => file.type === 'chunk' && file.isEntry);
    if (!entry) {
      throw new Error('Vite did not emit a Worker entry chunk.');
    }
    writeFileSync(
      join(scratch, 'wrangler.json'),
      JSON.stringify({ ...options.config, main: entry.fileName, assets: options.assets }),
      { mode: 0o600 },
    );
    return await prepareCfBuildOutput(scratch, options.accountId, undefined, options.projectRoot, {
      isPreview: options.isPreview,
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Bundle Void's generated thin static Worker before handing it to cf as prebuilt output. */
export async function prepareCfStaticBuildOutput(options: {
  projectRoot: string;
  configPath: string;
  assetsDirectory: string;
  accountId: string;
  /** Prepare the output for `cf previews deploy` instead of a production version. */
  isPreview?: boolean;
}): Promise<CfBuildOutput | null> {
  const raw = record(JSON.parse(readFileSync(options.configPath, 'utf8')));
  if (!raw || typeof raw.main !== 'string' || basename(raw.main) !== raw.main) {
    return null;
  }
  const entry = join(dirname(options.configPath), raw.main);
  if (!existsSync(entry)) {
    return null;
  }
  return prepareBundledBuildOutput({
    projectRoot: options.projectRoot,
    entry,
    scratchPrefix: 'void-cf-static-',
    config: raw,
    assets: { ...record(raw.assets), directory: resolve(options.assetsDirectory) },
    accountId: options.accountId,
    isPreview: options.isPreview,
  });
}

/** Bundle an adapter-produced Worker and copy only its public framework assets. */
export async function prepareCfFrameworkBuildOutput(options: {
  projectRoot: string;
  configPath: string;
  accountId: string;
  astroImages?: { binding: string };
}): Promise<CfBuildOutput | null> {
  // The root config is JSONC: it may be hand-written, or restored from void.lock.json with Void's
  // published-traffic comment.
  const raw = readGeneratedWranglerConfigFile(options.configPath);
  const assets = record(raw.assets);
  if (typeof raw.main !== 'string' || typeof assets?.directory !== 'string') {
    return null;
  }
  const configDirectory = dirname(options.configPath);
  const entry = resolve(configDirectory, raw.main);
  const sourceAssets = resolve(configDirectory, assets.directory);
  if (!existsSync(entry) || !existsSync(sourceAssets)) {
    return null;
  }

  const publicAssets = mkdtempSync(join(tmpdir(), 'void-cf-framework-assets-'));
  try {
    const ignored = cloudflareAssetIgnore(sourceAssets);
    const realAssets = realpathSync(sourceAssets);
    for (const file of readdirSync(sourceAssets, { recursive: true, withFileTypes: true })) {
      if (file.isDirectory()) {
        continue;
      }
      const absolute = join(file.parentPath, file.name);
      const name = relative(sourceAssets, absolute).replaceAll('\\', '/');
      // cf reads the framework's own root _headers and _redirects from the prebuilt assets.
      if (name !== '_headers' && name !== '_redirects' && ignored.ignores(name)) {
        continue;
      }
      const destination = join(publicAssets, name);
      mkdirSync(dirname(destination), { recursive: true });
      if (file.isSymbolicLink()) {
        const target = realpathSync(absolute);
        if (!isInside(realAssets, target)) {
          throw new Error('The framework assets contain a symlink outside the asset directory.');
        }
        copyFileSync(target, destination);
      } else if (file.isFile()) {
        copyFileSync(absolute, destination);
      }
    }
    const prepared = await prepareBundledBuildOutput({
      projectRoot: options.projectRoot,
      entry,
      scratchPrefix: 'void-cf-framework-',
      config:
        options.astroImages && raw.images === undefined
          ? { ...raw, images: options.astroImages }
          : raw,
      assets: { ...assets, directory: publicAssets },
      accountId: options.accountId,
      external: [/^cloudflare:/, /^node:/],
    });
    return prepared ? { ...prepared, assetsDirectory: sourceAssets } : null;
  } finally {
    rmSync(publicAssets, { recursive: true, force: true });
  }
}
