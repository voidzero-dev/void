/**
 * The CSP step the generated app mounts right after its request middleware when
 * `void.config.ts` sets `csp`. Apps without `csp` never import this module.
 */
import type { MiddlewareHandler } from 'hono';
import { matchPage } from '../../pages/match.ts';
import type { CloudEnv } from '../handler/index.ts';
import { requestLocal } from '../request-local.ts';
import type { RequestLocal } from '../request-local.ts';
import { sendsStaticAssetBody } from '../routing/static-asset-marker.ts';
import { CSP_REPORT_PATH, cspHeader, resolveCspConfig } from './policy.ts';
import type { CspConfig } from './policy.ts';
import { createCspReportHandler } from './report.ts';

type CspRequestState = {
  /** One nonce per request, kept through rewrites and fallbacks, which re-enter the app with a new Hono context. */
  nonce: RequestLocal<string>;
  /** Policies this request's CSP steps sent, so a rewrite's outer pass knows the response has one. */
  sent: RequestLocal<Set<string>>;
  /**
   * Bodies of pages sent with `csp: false`. If `/old` rewrites to one, `/old` adds no policy.
   * An older Void creates the state without this.
   */
  withoutPolicy?: WeakSet<ReadableStream>;
};

/**
 * On `globalThis` under a `Symbol.for` key, so a second copy of this module (Vite's SSR
 * module runner beside the bundled runtime) reads the same request's nonce. A dependency can load
 * an older Void beside the app's, so keep the key and only add fields.
 */
const CSP_STATE_SYMBOL: unique symbol = Symbol.for('void.cspRequestState.v1');
const shared = globalThis as { [CSP_STATE_SYMBOL]?: CspRequestState };
shared[CSP_STATE_SYMBOL] ??= {
  nonce: requestLocal(() =>
    btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))),
  ),
  sent: requestLocal(() => new Set<string>()),
};
const { nonce: cspNonce, sent: sentPolicies }: CspRequestState = shared[CSP_STATE_SYMBOL];
const withoutPolicy = (shared[CSP_STATE_SYMBOL].withoutPolicy ??= new WeakSet());

export type CspMiddlewareOptions = {
  config: true | CspConfig;
  /** `'sha256-…'` sources for inline scripts Void builds into pages. */
  scriptHashes?: ReadonlyArray<string>;
  dev?: boolean;
  /** Whether the app has Pages, so reports can name the route pattern. */
  pages?: boolean;
};

const POLICY_HEADERS = ['content-security-policy', 'content-security-policy-report-only'];

const SECURE_HEADERS_CONFLICT =
  "[void] This response has a second Content Security Policy built with the request's nonce, such as one from Hono's secureHeaders, beside `csp` in void.config.ts. " +
  "Browsers enforce both, so use one: remove `csp`, or remove secureHeaders' contentSecurityPolicy. " +
  'https://void.cloud/guide/pages-routing/content-security-policy#use-hono-s-secureheaders-instead';

const APP_NONCE_CONFLICT =
  '[void] Middleware replaced secureHeadersNonce while `csp` is set in void.config.ts. ' +
  "Void rendered this page's tags with the app's nonce, but its policy allows only Void's, so the browser blocks them. " +
  'Use one: remove `csp`, or stop setting secureHeadersNonce and let Void make the nonce. ' +
  'https://void.cloud/guide/pages-routing/content-security-policy#use-hono-s-secureheaders-instead';

function isHtml(response: Response): boolean {
  return response.headers.get('content-type')?.toLowerCase().startsWith('text/html') === true;
}

/** @internal Generated code mounts this; apps set `csp` in `void.config.ts`. */
export function createCspMiddleware({
  config,
  scriptHashes,
  dev = false,
  pages = false,
}: CspMiddlewareOptions): MiddlewareHandler<CloudEnv> {
  const resolved = resolveCspConfig(config);
  const warned = new Set<string>();
  const warnOnce = (key: string, message: string): void => {
    if (!warned.has(key)) {
      warned.add(key);
      console.warn(message);
    }
  };
  /** A second source of policy: an error in `void dev`, a warning once in production. */
  const conflict = (key: string, message: string): void => {
    if (dev) {
      throw new Error(message);
    }
    warnOnce(key, message);
  };
  const handleReport =
    resolved.report === true
      ? createCspReportHandler({
          routePattern: (path) => (pages ? matchPage(path)?.pattern : undefined),
          write: (line) => console.warn(line),
          dev,
        })
      : undefined;

  return async (c, next) => {
    // Before app middleware, so a signed-out page's reports still arrive.
    if (handleReport && c.req.method === 'POST' && c.req.path === CSP_REPORT_PATH) {
      return handleReport(c.req.raw);
    }
    const nonce = cspNonce.get();
    // Void's renderers and apps that read Hono's variable both get this nonce.
    c.set('secureHeadersNonce', nonce);
    c.set('csp', structuredClone(resolved));
    await next();

    // A file served from assets, such as public/*.html, holds no nonce, so a policy would only
    // block its inline tags. It gets none, as it would when assets answer before the Worker,
    // even if auth or a rule changed its headers.
    if (sendsStaticAssetBody(c)) {
      return;
    }
    const sent = sentPolicies.get();
    const existing = POLICY_HEADERS.flatMap(
      (header) => c.res.headers.get(header)?.split(', ') ?? [],
    );
    // A rewrite's destination already sent its policy for this response. Sources never hold ", ".
    if (existing.some((value) => sent.has(value))) {
      return;
    }
    const { body } = c.res;
    // After a rewritten HEAD request the body is gone, and the destination already set the headers.
    if (!isHtml(c.res) || body === null || withoutPolicy.has(body)) {
      return;
    }
    const policy = c.get('csp');
    // A path that sends `csp: false` gets no Void policy, so another source can't conflict.
    if (!policy) {
      withoutPolicy.add(body);
      return;
    }
    // Middleware that makes its own nonce, as apps did before `csp`, leaves Void's tags with a
    // nonce Void's policy doesn't allow.
    if (c.get('secureHeadersNonce') !== nonce) {
      conflict('app-nonce', APP_NONCE_CONFLICT);
    }
    // Only code that read secureHeadersNonce, such as secureHeaders' NONCE, can put this
    // request's nonce in a policy; a routing.headers rule can't know it.
    if (existing.some((value) => value.includes(`'nonce-${nonce}'`))) {
      conflict('secure-headers', SECURE_HEADERS_CONFLICT);
    }
    const [name, value] = cspHeader(policy, {
      nonce,
      scriptHashes,
      dev,
      onInvalid: (directive, source) =>
        warnOnce(
          `${directive}|${String(source)}`,
          `[void] Dropped ${JSON.stringify(source)} from the CSP's ${directive}: a source can't hold whitespace, ";" or ",", and Void adds the nonce itself.`,
        ),
    });
    sent.add(value);
    // Append, so a policy from routing.headers or the app's middleware stays and browsers apply both.
    c.header(name, value, { append: true });
  };
}
