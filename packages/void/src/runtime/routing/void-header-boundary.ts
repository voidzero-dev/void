import { ACCESS_IDENTITY_BINDING, ACCESS_IDENTITY_HEADER_PREFIX, VoidHeader } from '@void/edge';
import {
  checkVoidCredential,
  isAssertedVoidHeader,
  isVoidCredentialHeader,
  stripAtVoidEdge,
} from '@void/edge/void-header-strip';
import { currentRequestResources } from '../request-local.ts';

/*
 * The runtime's side of record 0103. Every server entry uses these: the Worker's
 * `createWorkerFetch`, the built Node server, the Node dev server and the framework wrapper. Imports
 * only `@void/edge` and the request scope, so the Vite plugin can load it and the wrapper can bundle
 * it on its own.
 */

const ORIGINAL_URL = VoidHeader.OriginalUrl.name.toLowerCase();

/** Only read this on requests from a platform dispatch that sets the header itself. */
export function readDispatchOriginalUrl(request: Request): URL | null {
  const original = request.headers.get(ORIGINAL_URL);
  return original ? URL.parse(original) : null;
}

/** A credential the runtime reads: the project token, the cron secret or the dev trigger token. */
export type RuntimeCredential = 'project' | 'cron' | 'dev';

const viteModules = new WeakSet<Request>();
/**
 * Whether the dev server sent this request for one of Vite's modules, so that Vite answers it once the
 * app's middleware has run. A rewrite, or a call that middleware makes, is another request.
 */
export const isViteModule = (request: Request): boolean => viteModules.has(request);

/** What the runtime's entry found, and the request it passes on. */
export type VoidRuntimeEntry = {
  request: Request;
  /** The credentials the request proved before the entry deleted them. */
  credentials: ReadonlySet<RuntimeCredential>;
};

const NO_CREDENTIALS: ReadonlySet<RuntimeCredential> = new Set();

function configuredSecret(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * Takes a request entering the runtime. It checks the project token (`__VOID_PROXY_TOKEN`), the cron
 * secret (`CRON_SECRET`) and, on the dev server, `devAuth`, in constant time, and deletes every
 * credential header so app middleware never sees one. With `stripAsserted`, it also deletes the
 * asserted headers (`Void-*`, `X-Void-Original-URL`, …) that no Void dispatch stripped.
 * `__VOID_ACCESS_IDENTITY` says how much dispatch strips:
 *
 * - absent (native Cloudflare, dev, Node, prerender): nothing, so every asserted header goes;
 * - `'1'` (an older dispatch): only `Void-Access-*` and `X-Void-Original-URL`, which it also
 *   sets, so those stay and the rest go;
 * - `'2'` or later: every asserted header, so nothing goes.
 *
 * Credentials go whatever the binding says, because platform-to-project calls carry them.
 */
export function enterVoidRuntime(
  request: Request,
  env: Record<string, unknown>,
  options: { devAuth?: string; stripAsserted: boolean },
): VoidRuntimeEntry {
  const binding = env[ACCESS_IDENTITY_BINDING];
  const stripsAsserted = options.stripAsserted && (binding === undefined || binding === '1');
  const names = [...request.headers.keys()];
  const forged = stripsAsserted
    ? names.filter(
        (name) =>
          isAssertedVoidHeader(name, 'request') &&
          !(
            binding === '1' &&
            (name.startsWith(ACCESS_IDENTITY_HEADER_PREFIX) || name === ORIGINAL_URL)
          ),
      )
    : [];
  const credentialNames = names.filter(isVoidCredentialHeader);
  if (forged.length === 0 && credentialNames.length === 0) {
    return { request, credentials: NO_CREDENTIALS };
  }
  const credentials = new Set<RuntimeCredential>();
  if (
    checkVoidCredential(
      request.headers,
      VoidHeader.ProjectAuth,
      configuredSecret(env.__VOID_PROXY_TOKEN),
    )
  ) {
    credentials.add('project');
  }
  if (
    checkVoidCredential(request.headers, VoidHeader.CronAuth, configuredSecret(env.CRON_SECRET))
  ) {
    credentials.add('cron');
  }
  if (checkVoidCredential(request.headers, VoidHeader.DevAuth, options.devAuth)) {
    credentials.add('dev');
  }
  const headers = new Headers(request.headers);
  for (const name of [...forged, ...credentialNames]) {
    headers.delete(name);
  }
  const passed = new Request(request, { headers });
  if (checkVoidCredential(request.headers, VoidHeader.DevModuleAuth, options.devAuth)) {
    viteModules.add(passed);
  }
  return { request: passed, credentials };
}

/**
 * Deletes asserted response headers, such as the runtime's `X-Void-No-Match` signal to dispatch,
 * when no dispatch sits in front to read and strip them. Behind any platform the runtime leaves
 * them, because dispatch reads them first.
 */
export function stripUntrustedVoidResponseHeaders(
  response: Response,
  env: Record<string, unknown>,
): Response {
  if (
    env[ACCESS_IDENTITY_BINDING] !== undefined ||
    ![...response.headers.keys()].some((name) => isAssertedVoidHeader(name, 'response'))
  ) {
    return response;
  }
  // The response's own headers may be immutable, as on a `fetch()` or Cache API response.
  const stripped = new Response(response.body, response);
  stripAtVoidEdge(stripped.headers, 'response');
  return stripped;
}

// Every copy of this module (Vite's SSR runner beside a bundled one) shares one key.
const CREDENTIALS_KEY_SYMBOL = Symbol.for('void.runtimeCredentials.v1');
const shared = globalThis as { [CREDENTIALS_KEY_SYMBOL]?: object };
shared[CREDENTIALS_KEY_SYMBOL] ??= {};
const CREDENTIALS_KEY: object = shared[CREDENTIALS_KEY_SYMBOL];

/** Records on the request scope what the entry found. Call it once the entry opens the scope. */
export function recordRuntimeCredentials(credentials: ReadonlySet<RuntimeCredential>): void {
  currentRequestResources()?.set(CREDENTIALS_KEY, credentials);
}

/**
 * Whether this request proved the project token, the cron secret or the dev trigger token at the
 * runtime's entry. `/__void/*` handlers check this, not the header. False outside a request.
 */
export function hasRuntimeCredential(credential: RuntimeCredential): boolean {
  const credentials = currentRequestResources()?.get(CREDENTIALS_KEY);
  return credentials instanceof Set && credentials.has(credential);
}
