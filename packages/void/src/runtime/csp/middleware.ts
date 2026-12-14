/**
 * The CSP step the generated app mounts right after its request middleware when
 * `void.config.ts` sets `csp`. Apps without `csp` never import this module.
 */
import type { MiddlewareHandler } from 'hono';
import { matchPage } from '../../pages/match.ts';
import type { CloudEnv } from '../handler/index.ts';
import { requestLocal } from '../request-local.ts';
import { CSP_REPORT_PATH, cspHeader, resolveCspConfig } from './policy.ts';
import type { CspConfig } from './policy.ts';
import { createCspReportHandler } from './report.ts';

/**
 * One nonce per request. The store keeps it through rewrites and fallbacks, which
 * re-enter the app with a new Hono context, so the header and every tag agree.
 */
const cspNonce = requestLocal(() =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))),
);

export type CspMiddlewareOptions = {
  config: true | CspConfig;
  /** `'sha256-…'` sources for inline scripts Void builds into pages. */
  scriptHashes?: ReadonlyArray<string>;
  dev?: boolean;
  /** Whether the app has Pages, so reports can name the route pattern. */
  pages?: boolean;
};

/** Policies this request's CSP steps sent, so a rewrite's outer pass knows the response has one. */
const sentPolicies = requestLocal(() => new Set<string>());

const POLICY_HEADERS = ['content-security-policy', 'content-security-policy-report-only'];

const SECURE_HEADERS_CONFLICT =
  "[void] This response has a second Content Security Policy built with the request's nonce, such as one from Hono's secureHeaders, beside `csp` in void.config.ts. " +
  "Browsers enforce both, so use one: remove `csp`, or remove secureHeaders' contentSecurityPolicy. " +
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

    const sent = sentPolicies.get();
    const existing = POLICY_HEADERS.flatMap(
      (header) => c.res.headers.get(header)?.split(', ') ?? [],
    );
    // A rewrite's destination already sent its policy for this response. Sources never hold ", ".
    if (existing.some((value) => sent.has(value))) {
      return;
    }
    // Only code that read secureHeadersNonce, such as secureHeaders' NONCE, can put this
    // request's nonce in a policy; a routing.headers rule can't know it.
    if (existing.some((value) => value.includes(`'nonce-${nonce}'`))) {
      if (dev) {
        throw new Error(SECURE_HEADERS_CONFLICT);
      }
      warnOnce('secure-headers', SECURE_HEADERS_CONFLICT);
    }
    const policy = c.get('csp');
    if (!policy || !isHtml(c.res)) {
      return;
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
