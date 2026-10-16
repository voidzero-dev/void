import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isRecord } from '@void/deploy-core';
import { parse } from 'jsonc-parser';
import { dirname, join, relative } from 'pathslash';
import { setJsoncValue } from './config.ts';

export type CloudflareFrameworkDeployConfig = Readonly<{
  configPath: string;
  deployPointerPath: string;
  name: string;
  accountId: string;
  main: string;
  assetsDirectory: string;
  compatibilityDate: string;
  compatibilityFlags?: ReadonlyArray<string>;
  assetsIgnore?: ReadonlyArray<string>;
  crons?: ReadonlyArray<string>;
  requiredSecrets?: ReadonlyArray<string>;
  versionMetadataBinding?: string;
  ai?: Readonly<{ binding: string; gateway?: string }>;
  browser?: Readonly<{ binding: string }>;
  /**
   * `assets.run_worker_first`. Cloudflare serves a request it does not match
   * from the asset directory when a file exists there, without starting the
   * Worker. Defaults to `true`, which starts the Worker for every request.
   */
  runWorkerFirst?: boolean | ReadonlyArray<string>;
  /** Cloudflare Images binding for `env.IMAGES` reads; an authored `images` entry is kept. */
  images?: Readonly<{ binding: string }>;
}>;

/**
 * Point a standalone framework Worker at the canonical root Cloudflare state.
 *
 * Resource ids and deployment history remain in the user's root wrangler
 * config. The generated deploy pointer contains only a relative path back to
 * that file, so Wrangler uploads the exact config Void verifies.
 */
export function writeCloudflareFrameworkDeployConfig(
  options: CloudflareFrameworkDeployConfig,
): boolean {
  const initial = existsSync(options.configPath)
    ? readFileSync(options.configPath, 'utf8')
    : '{}\n';
  let content = initial;
  const upsert = (path: Array<string>, value: unknown): void => {
    content = setJsoncValue(content, path, value);
  };

  const readConfig = (): Record<string, unknown> => {
    const parsed: unknown = parse(content);
    if (!isRecord(parsed)) {
      throw new Error('Cloudflare framework config must be a JSON object.');
    }
    return parsed;
  };

  upsert(['name'], options.name);
  upsert(['account_id'], options.accountId);
  upsert(['main'], options.main);
  upsert(['compatibility_date'], options.compatibilityDate);
  if (options.versionMetadataBinding && readConfig().version_metadata === undefined) {
    upsert(['version_metadata'], { binding: options.versionMetadataBinding });
  }
  if (options.compatibilityFlags && options.compatibilityFlags.length > 0) {
    const config = readConfig();
    const current = Array.isArray(config.compatibility_flags)
      ? config.compatibility_flags.filter((flag): flag is string => typeof flag === 'string')
      : [];
    upsert(['compatibility_flags'], [...new Set([...current, ...options.compatibilityFlags])]);
  }
  upsert(['no_bundle'], false);
  upsert(['assets', 'directory'], options.assetsDirectory);
  upsert(['assets', 'binding'], 'ASSETS');
  upsert(['assets', 'run_worker_first'], options.runWorkerFirst ?? true);
  upsert(['assets', 'not_found_handling'], 'none');
  if (options.crons !== undefined) {
    upsert(['triggers', 'crons'], [...options.crons]);
  }
  if (options.requiredSecrets && options.requiredSecrets.length > 0) {
    const { secrets } = readConfig();
    if (secrets !== undefined && !isRecord(secrets)) {
      throw new Error('Cloudflare framework config has a malformed secrets field.');
    }
    const required = secrets?.required;
    if (
      required !== undefined &&
      (!Array.isArray(required) || !required.every((name) => typeof name === 'string'))
    ) {
      throw new Error('Cloudflare framework config has a malformed secrets.required field.');
    }
    const current = required ?? [];
    upsert(['secrets', 'required'], [...new Set([...current, ...options.requiredSecrets])]);
  }

  if (options.ai) {
    const { ai } = readConfig();
    if (ai === undefined) {
      upsert(['ai'], { binding: options.ai.binding });
    }
    const binding =
      isRecord(ai) && typeof ai.binding === 'string' ? ai.binding : options.ai.binding;
    if (binding !== 'AI') {
      upsert(['vars', '__VOID_AI_BINDING'], binding);
    }
    if (options.ai.gateway) {
      upsert(['vars', '__VOID_AI_GATEWAY'], options.ai.gateway);
    }
  }

  if (options.images && readConfig().images === undefined) {
    upsert(['images'], { binding: options.images.binding });
  }

  if (options.browser) {
    const { browser } = readConfig();
    if (browser === undefined) {
      upsert(['browser'], { binding: options.browser.binding });
    }
    const binding =
      isRecord(browser) && typeof browser.binding === 'string'
        ? browser.binding
        : options.browser.binding;
    if (binding !== 'BROWSER') {
      upsert(['vars', '__VOID_BROWSER_BINDING'], binding);
    }
  }

  let changed = content !== initial;
  if (changed) {
    writeFileSync(options.configPath, content);
  }

  const pointer = `${JSON.stringify(
    {
      configPath: relative(dirname(options.deployPointerPath), options.configPath),
      auxiliaryWorkers: [],
    },
    null,
    2,
  )}\n`;
  const previousPointer = existsSync(options.deployPointerPath)
    ? readFileSync(options.deployPointerPath, 'utf8')
    : null;
  if (previousPointer !== pointer) {
    mkdirSync(dirname(options.deployPointerPath), { recursive: true });
    writeFileSync(options.deployPointerPath, pointer);
    changed = true;
  }

  if (options.assetsIgnore && options.assetsIgnore.length > 0) {
    const ignorePath = join(dirname(options.configPath), options.assetsDirectory, '.assetsignore');
    const previousIgnore = existsSync(ignorePath) ? readFileSync(ignorePath, 'utf8') : null;
    const existingLines = new Set((previousIgnore ?? '').split(/\r?\n/));
    let ignore = previousIgnore ?? '';
    if (ignore.length > 0 && !ignore.endsWith('\n') && !ignore.endsWith('\r')) {
      ignore += '\n';
    }
    for (const pattern of options.assetsIgnore) {
      if (!existingLines.has(pattern)) {
        ignore += `${pattern}\n`;
      }
    }
    if (previousIgnore !== ignore) {
      writeFileSync(ignorePath, ignore);
      changed = true;
    }
  }
  return changed;
}
