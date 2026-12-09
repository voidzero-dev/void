import { mkdirSync } from 'node:fs';
import { getWorkerBundleDir, getWorkerConfigPath } from '@cloudflare/build-output-utils';
import type { CloudflareConfig } from '@cloudflare/vite-plugin';
import { join } from 'pathslash';
import type { Plugin } from 'vite';
import { voidWarn } from './log.ts';
import { readVoidDevCredentials } from './plugin-ai-setup.ts';
import { writeFileAtomic } from './shared/atomic-write.ts';
import { DEFAULT_WORKER_COMPAT_DATE } from './shared/browser-compat.ts';
import { resolveBrowserRemoteMode, shouldUseRemoteBrowser } from './shared/browser-remote.ts';
import type { BrowserRemoteMode } from './shared/browser-remote.ts';

export const VOID_BROWSER_PROXY_WORKER_NAME = 'void-internal-browser-proxy';
export const VOID_BROWSER_PROXY_ENTRYPOINT = 'BrowserRunProxy';
export const VOID_BROWSER_PROXY_VIRTUAL_ID = 'virtual:void-browser-proxy';
const RESOLVED_VIRTUAL_ID = `\0${VOID_BROWSER_PROXY_VIRTUAL_ID}`;

type VoidDevBrowserCredentials = {
  token: string;
  projectId: string;
  proxyUrl: string;
  accessCredentials?: string;
};

export type CloudflareBrowserRemoteOptions = {
  browserRemote?: BrowserRemoteMode;
  directCloudflareDestination: boolean;
  enableVoidDevBrowserProxy?: boolean;
  readVoidCredentials?: (root: string) => ReturnType<typeof readVoidDevCredentials>;
};

/**
 * Self-contained auxiliary Worker script exposing `BrowserRunProxy` (`WorkerEntrypoint`)
 * for `vp dev` and `vp preview` on Void platform projects. Credentials stay isolated
 * inside this auxiliary Worker's `env` so the app Worker never sees Void platform tokens
 * (avoiding cross-binding side effects with `void/ai`) while both `void/image` and direct
 * `env.BROWSER.quickAction()` calls route through the Void platform proxy.
 */
export function createVoidBrowserProxyWorkerScript(): string {
  return [
    'import { WorkerEntrypoint } from "cloudflare:workers";',
    '',
    'const REMOTE_SESSION_MESSAGE =',
    '  "Browser Sessions (Puppeteer/Playwright) are not available with remote Browser Run through the Void platform proxy. Use quickAction() / void/image, or set VOID_BROWSER_REMOTE=never to run locally with Chromium.";',
    '',
    'function scopedAccessHeaders(env, targetUrl) {',
    '  let origin;',
    '  try {',
    '    const target = new URL(targetUrl);',
    '    if (target.protocol !== "https:" || target.username || target.password) {',
    '      return {};',
    '    }',
    '    origin = target.origin;',
    '  } catch {',
    '    return {};',
    '  }',
    '  const encoded = env.__VOID_BROWSER_ACCESS_CREDENTIALS;',
    '  if (typeof encoded !== "string" || !encoded) {',
    '    return {};',
    '  }',
    '  try {',
    '    const records = JSON.parse(encoded);',
    '    if (!records || typeof records !== "object" || Array.isArray(records)) {',
    '      return {};',
    '    }',
    '    if (!Object.prototype.hasOwnProperty.call(records, origin)) {',
    '      return {};',
    '    }',
    '    const entry = records[origin];',
    '    if (!entry || typeof entry !== "object") {',
    '      return {};',
    '    }',
    '    if (',
    '      typeof entry.CF_ACCESS_CLIENT_ID === "string" &&',
    '      entry.CF_ACCESS_CLIENT_ID.length > 0 &&',
    '      typeof entry.CF_ACCESS_CLIENT_SECRET === "string" &&',
    '      entry.CF_ACCESS_CLIENT_SECRET.length > 0',
    '    ) {',
    '      return {',
    '        "CF-Access-Client-Id": entry.CF_ACCESS_CLIENT_ID,',
    '        "CF-Access-Client-Secret": entry.CF_ACCESS_CLIENT_SECRET,',
    '      };',
    '    }',
    '    if (typeof entry.CF_ACCESS_TOKEN === "string" && entry.CF_ACCESS_TOKEN.length > 0) {',
    '      return { "cf-access-token": entry.CF_ACCESS_TOKEN };',
    '    }',
    '  } catch {',
    '    return {};',
    '  }',
    '  return {};',
    '}',
    '',
    'function remoteSessionErrorResponse() {',
    '  return Response.json(',
    '    { success: false, errors: [{ message: REMOTE_SESSION_MESSAGE }] },',
    '    { status: 501 },',
    '  );',
    '}',
    '',
    'export class BrowserRunProxy extends WorkerEntrypoint {',
    '  async quickAction(action, options) {',
    '    const proxyUrl = this.env.__VOID_BROWSER_PROXY_URL;',
    '    const token = this.env.__VOID_BROWSER_TOKEN;',
    '    const projectId = this.env.__VOID_BROWSER_PROJECT_ID;',
    '    if (!proxyUrl || !token || !projectId) {',
    '      return Response.json(',
    '        {',
    '          success: false,',
    '          errors: [{',
    '            message:',
    '              "Remote Browser Run proxy is not configured. Run `void connect` or set VOID_BROWSER_REMOTE=never.",',
    '          }],',
    '        },',
    '        { status: 500 },',
    '      );',
    '    }',
    '    const endpoint = `${String(proxyUrl).replace(/\\/+$/, "")}/browser/quick-action`;',
    '    const response = await fetch(endpoint, {',
    '      method: "POST",',
    '      headers: {',
    '        "Content-Type": "application/json",',
    '        Authorization: `Bearer ${token}`,',
    '        ...scopedAccessHeaders(this.env, endpoint),',
    '      },',
    '      body: JSON.stringify({ projectId, action, options }),',
    '    });',
    '    if (response.status === 404 || response.status === 405) {',
    '      await response.body?.cancel().catch(() => {});',
    '      return Response.json(',
    '        {',
    '          success: false,',
    '          errors: [{',
    '            message:',
    '              `The connected Void platform does not support remote Browser Run yet (\\`POST /browser/quick-action\\` returned HTTP ${response.status}). Upgrade your Void platform installation, or set VOID_BROWSER_REMOTE=never to run locally with Chromium.`,',
    '          }],',
    '        },',
    '        { status: 501 },',
    '      );',
    '    }',
    '    return response;',
    '  }',
    '  async fetch() {',
    '    return remoteSessionErrorResponse();',
    '  }',
    '  async acquire() {',
    '    throw new Error(REMOTE_SESSION_MESSAGE);',
    '  }',
    '  async launch() {',
    '    throw new Error(REMOTE_SESSION_MESSAGE);',
    '  }',
    '  async connectSession() {',
    '    throw new Error(REMOTE_SESSION_MESSAGE);',
    '  }',
    '  async getLiveView() {',
    '    throw new Error(REMOTE_SESSION_MESSAGE);',
    '  }',
    '  async listSessions() {',
    '    throw new Error(REMOTE_SESSION_MESSAGE);',
    '  }',
    '  async history() {',
    '    throw new Error(REMOTE_SESSION_MESSAGE);',
    '  }',
    '  async limits() {',
    '    throw new Error(REMOTE_SESSION_MESSAGE);',
    '  }',
    '  async getSession() {',
    '    throw new Error(REMOTE_SESSION_MESSAGE);',
    '  }',
    '  async closeSession() {',
    '    throw new Error(REMOTE_SESSION_MESSAGE);',
    '  }',
    '  async script() {',
    '    throw new Error(REMOTE_SESSION_MESSAGE);',
    '  }',
    '  async sessions() {',
    '    throw new Error(REMOTE_SESSION_MESSAGE);',
    '  }',
    '}',
    '',
    'export default {',
    '  fetch() {',
    '    return new Response("Not Found", { status: 404 });',
    '  },',
    '};',
    '',
  ].join('\n');
}

export function createVoidBrowserProxyVirtualPlugin(): Plugin {
  return {
    name: 'void:browser-proxy-virtual',
    resolveId(id) {
      if (id === VOID_BROWSER_PROXY_VIRTUAL_ID) {
        return RESOLVED_VIRTUAL_ID;
      }
    },
    load(id) {
      if (id === RESOLVED_VIRTUAL_ID) {
        return createVoidBrowserProxyWorkerScript();
      }
    },
  };
}

function buildVoidBrowserProxyBindings(credentials: VoidDevBrowserCredentials) {
  return {
    __VOID_BROWSER_PROXY_URL: { type: 'text', value: credentials.proxyUrl },
    __VOID_BROWSER_TOKEN: { type: 'text', value: credentials.token },
    __VOID_BROWSER_PROJECT_ID: { type: 'text', value: credentials.projectId },
    ...(credentials.accessCredentials
      ? {
          __VOID_BROWSER_ACCESS_CREDENTIALS: { type: 'text', value: credentials.accessCredentials },
        }
      : {}),
  } satisfies NonNullable<CloudflareConfig['worker']['env']>;
}

function getBrowserBindings(env: NonNullable<CloudflareConfig['worker']['env']>) {
  return Object.entries(env).filter(
    (entry): entry is [string, Extract<(typeof env)[string], { type: 'browser' }>] =>
      entry[1].type === 'browser',
  );
}

/**
 * In `vp dev` on a Void platform project with `browser.remote: "always"`, replace
 * the app Worker's local `browser` binding(s) with a service binding to the isolated
 * `BrowserRunProxy` and return the Worker to register. Without a linked Void session,
 * keep those bindings local, including bindings authored with `remote: true`.
 */
export function applyDevVoidBrowserProxy(
  worker: CloudflareConfig['worker'],
  root: string,
  readCredentials: (
    root: string,
  ) => ReturnType<typeof readVoidDevCredentials> = readVoidDevCredentials,
): CloudflareConfig['worker'] | undefined {
  const env = worker.env;
  if (!env) {
    return undefined;
  }
  const browserBindings = getBrowserBindings(env);
  if (browserBindings.length === 0) {
    return undefined;
  }
  const credentials = readCredentials(root);
  if (credentials.status !== 'ok') {
    for (const [name, binding] of browserBindings) {
      if (binding.dev?.remote === true) {
        env[name] = { ...binding, dev: { ...binding.dev, remote: false } };
      }
    }
    const hint =
      credentials.status === 'no-token'
        ? 'You are not signed in to Void. Run `void account login`'
        : 'This app is not linked to a Void project. Run `void project link`';
    voidWarn(
      `Browser Run is using local Chromium. ${hint} and restart the dev server to use remote Browser Run.`,
    );
    return undefined;
  }
  for (const [name] of browserBindings) {
    env[name] = {
      type: 'worker',
      worker: VOID_BROWSER_PROXY_WORKER_NAME,
      exportName: VOID_BROWSER_PROXY_ENTRYPOINT,
    };
  }
  return {
    name: VOID_BROWSER_PROXY_WORKER_NAME,
    entrypoint: VOID_BROWSER_PROXY_VIRTUAL_ID,
    compatibilityDate: worker.compatibilityDate ?? DEFAULT_WORKER_COMPAT_DATE,
    env: buildVoidBrowserProxyBindings(credentials),
  };
}

type PreviewWorkerConfig = Pick<CloudflareConfig['worker'], 'env'> & {
  compatibilityDate?: string;
};

/**
 * Apply `browser.remote` / `VOID_BROWSER_REMOTE` to the private preview Build Output
 * copy so live fallback Browser Run renders in `vp preview` honor the `build` phase
 * matrix across both direct Cloudflare and Void platform destinations.
 */
export function applyPreviewBrowserRemoteConfig(
  previewDir: string,
  root: string,
  worker: PreviewWorkerConfig,
  options: CloudflareBrowserRemoteOptions | undefined,
): void {
  if (!options || !worker.env) {
    return;
  }
  const browserBindings = getBrowserBindings(worker.env);
  if (browserBindings.length === 0) {
    return;
  }

  let voidProxyCredentials: VoidDevBrowserCredentials | undefined;
  const readCredentials = options.readVoidCredentials ?? readVoidDevCredentials;

  for (const [name, binding] of browserBindings) {
    const resolvedBrowserRemote =
      typeof binding.dev?.remote === 'boolean' ? binding.dev.remote : undefined;
    const mode = resolveBrowserRemoteMode(options.browserRemote, resolvedBrowserRemote);
    const useRemoteInPreview = shouldUseRemoteBrowser(mode, 'build');

    if (options.directCloudflareDestination) {
      if (useRemoteInPreview) {
        worker.env[name] = { ...binding, dev: { ...binding.dev, remote: true } };
      } else if (resolvedBrowserRemote === true) {
        worker.env[name] = { ...binding, dev: { ...binding.dev, remote: false } };
      }
      continue;
    }

    if (useRemoteInPreview) {
      if (!voidProxyCredentials) {
        const result = readCredentials(root);
        if (result.status === 'ok') {
          voidProxyCredentials = {
            token: result.token,
            projectId: result.projectId,
            proxyUrl: result.proxyUrl,
            accessCredentials: result.accessCredentials,
          };
        }
      }
      if (voidProxyCredentials) {
        worker.env[name] = {
          type: 'worker',
          worker: VOID_BROWSER_PROXY_WORKER_NAME,
          exportName: VOID_BROWSER_PROXY_ENTRYPOINT,
        };
      } else if (resolvedBrowserRemote === true) {
        worker.env[name] = { ...binding, dev: { ...binding.dev, remote: false } };
      }
    } else if (resolvedBrowserRemote === true) {
      worker.env[name] = { ...binding, dev: { ...binding.dev, remote: false } };
    }
  }

  if (voidProxyCredentials) {
    const proxyConfigPath = getWorkerConfigPath(previewDir, VOID_BROWSER_PROXY_WORKER_NAME);
    const proxyBundleDir = getWorkerBundleDir(previewDir, VOID_BROWSER_PROXY_WORKER_NAME);
    mkdirSync(proxyBundleDir, { recursive: true });
    writeFileAtomic(join(proxyBundleDir, 'index.mjs'), createVoidBrowserProxyWorkerScript());
    writeFileAtomic(
      proxyConfigPath,
      JSON.stringify({
        name: VOID_BROWSER_PROXY_WORKER_NAME,
        compatibilityDate: worker.compatibilityDate ?? DEFAULT_WORKER_COMPAT_DATE,
        compatibilityFlags: [],
        env: buildVoidBrowserProxyBindings(voidProxyCredentials),
        manifest: {
          type: 'complete',
          mainModule: 'index.mjs',
          modules: {
            'index.mjs': { type: 'esm' },
          },
        },
      }),
    );
  }
}
