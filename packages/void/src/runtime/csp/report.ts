/**
 * The built-in CSP report endpoint. Browsers POST violation reports here (`report-uri`);
 * Void logs one line per distinct violation, never the page URL or the full blocked URL,
 * and keeps the volume bounded per isolate without any binding.
 */

/** Bodies above this size are dropped unread. */
export const CSP_REPORT_MAX_BYTES: number = 16 * 1024;
/** Reports past this many in one Reporting API batch are ignored. */
export const CSP_REPORT_MAX_BATCH: number = 20;
/** Lines written per window, then one summary line. */
export const CSP_REPORT_LINES_PER_WINDOW: number = 50;
export const CSP_REPORT_WINDOW_MS: number = 60_000;

/** One violation, reduced to what can be logged without naming a person. */
export type CspViolation = {
  directive: string;
  /** `inline`, `eval`, a scheme such as `data:`, or an origin. */
  blocked: string;
  /** The document's path, before it's matched to a route pattern. */
  documentPath: string | undefined;
  reportOnly: boolean;
};

const MAX_FIELD = 280;

function clip(value: string): string {
  return value.length > MAX_FIELD ? value.slice(0, MAX_FIELD) : value;
}

/** `inline`, `eval`, a bare scheme, or an origin: never a path or query, which can name a person. */
export function blockedSource(value: unknown): string {
  if (typeof value !== 'string' || value === '') {
    return 'unknown';
  }
  if (/^(inline|eval|wasm-eval|trusted-types-[\w-]+)$/.test(value)) {
    return value;
  }
  try {
    const url = new URL(value);
    if (
      url.protocol === 'http:' ||
      url.protocol === 'https:' ||
      url.protocol === 'ws:' ||
      url.protocol === 'wss:'
    ) {
      return clip(url.origin);
    }
    return url.protocol;
  } catch {
    // Older browsers send a bare scheme ("data") or keyword.
    return clip(/^[a-z][\w+.-]*$/i.test(value) ? `${value}:` : 'unknown');
  }
}

function documentPath(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  try {
    return new URL(value).pathname;
  } catch {
    return undefined;
  }
}

function violation(body: Record<string, unknown>): CspViolation | undefined {
  // `application/csp-report` uses kebab-case; the Reporting API uses camelCase.
  const directive =
    body['effective-directive'] ?? body.effectiveDirective ?? body['violated-directive'];
  if (typeof directive !== 'string') {
    return undefined;
  }
  // `violated-directive` carries the policy's sources after the name. Anything but a plain
  // directive name is dropped: a newline or terminal escape would forge a log line.
  const name = directive.split(' ')[0];
  if (!/^[a-z][a-z-]*$/.test(name)) {
    return undefined;
  }
  return {
    directive: clip(name),
    blocked: blockedSource(body['blocked-uri'] ?? body.blockedURL),
    documentPath: documentPath(body['document-uri'] ?? body.documentURL),
    reportOnly: (body.disposition ?? 'enforce') === 'report',
  };
}

/** The violations in a report body, in either format browsers send. */
export function parseCspReports(json: unknown): Array<CspViolation> {
  const reports = Array.isArray(json) ? json.slice(0, CSP_REPORT_MAX_BATCH) : [json];
  const violations: Array<CspViolation> = [];
  for (const report of reports) {
    if (!report || typeof report !== 'object') {
      continue;
    }
    const record = report as Record<string, unknown>;
    const body =
      record['csp-report'] ?? (record.type === 'csp-violation' ? record.body : undefined);
    if (body && typeof body === 'object') {
      const parsed = violation(body as Record<string, unknown>);
      if (parsed) {
        violations.push(parsed);
      }
    }
  }
  return violations;
}

async function readBody(request: Request): Promise<string | undefined> {
  const length = Number(request.headers.get('content-length') ?? 0);
  if (length > CSP_REPORT_MAX_BYTES || !request.body) {
    return undefined;
  }
  const body: ReadableStream<unknown> = request.body;
  const reader = body.getReader();
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    if (!(value instanceof Uint8Array)) {
      await reader.cancel();
      return undefined;
    }
    size += value.byteLength;
    if (size > CSP_REPORT_MAX_BYTES) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

export type CspReportLogOptions = {
  /** Maps a document path to its route pattern, such as `/users/[id]`. */
  routePattern: (path: string) => string | undefined;
  write: (line: string) => void;
  /** In `void dev`, a hint under each line says what to change. */
  dev?: boolean;
  now?: () => number;
};

function hint(violation: CspViolation): string | undefined {
  // A nonce covers tags, never attributes.
  if (violation.directive === 'script-src-attr') {
    return `→ an inline event handler, such as onclick="…": attach it from a script instead`;
  }
  if (violation.directive === 'style-src-attr') {
    return `→ a style="…" attribute: use a class, or allow it with styleSrcAttr: ["'unsafe-inline'"], as the baseline does`;
  }
  if (violation.blocked === 'inline') {
    const tag = violation.directive.startsWith('style') ? '<style>' : '<script>';
    return `→ an inline ${tag} without a nonce: pass nonce={useNonce()}\n    docs: https://void.cloud/guide/pages-routing/content-security-policy#use-nonce`;
  }
  if (/^https?:\/\//.test(violation.blocked)) {
    const directive = violation.directive.replace(/-(elem|attr)$/, '');
    const camel = directive.replaceAll(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
    return `→ add it to csp.directives.${camel} in void.config.ts`;
  }
  return undefined;
}

/**
 * The report endpoint's handler. Each directive, blocked source and route is logged once per
 * window, and at most {@link CSP_REPORT_LINES_PER_WINDOW} lines per window, then one summary.
 * It always answers 204.
 */
export function createCspReportHandler({
  routePattern,
  write,
  dev = false,
  now = Date.now,
}: CspReportLogOptions): (request: Request) => Promise<Response> {
  let windowStart = 0;
  let written = 0;
  let suppressed = 0;
  const seen = new Set<string>();

  function startWindow(time: number): void {
    if (time - windowStart < CSP_REPORT_WINDOW_MS) {
      return;
    }
    if (suppressed > 0) {
      write(
        `CSP reports: ${suppressed} more in the last minute, not logged (limit ${CSP_REPORT_LINES_PER_WINDOW}/min)`,
      );
    }
    windowStart = time;
    written = 0;
    suppressed = 0;
    seen.clear();
  }

  return async (request) => {
    const text = await readBody(request).catch(() => undefined);
    let json: unknown;
    try {
      json = text === undefined ? undefined : JSON.parse(text);
    } catch {
      json = undefined;
    }
    startWindow(now());
    for (const report of parseCspReports(json)) {
      const route = (report.documentPath && routePattern(report.documentPath)) ?? 'an unknown page';
      const key = `${report.reportOnly}|${report.directive}|${report.blocked}|${route}`;
      if (seen.has(key)) {
        continue;
      }
      // Past the cap, nothing is remembered, so `seen` holds at most one window's lines.
      if (written >= CSP_REPORT_LINES_PER_WINDOW) {
        suppressed++;
        continue;
      }
      seen.add(key);
      written++;
      const what = `${report.directive} ${report.blocked} on ${route}`;
      if (dev) {
        // The terminal reads as a sentence, with what to change under it.
        const help = hint(report);
        const line = `CSP ${report.reportOnly ? 'would block' : 'blocked'} ${what}`;
        write(help ? `${line}\n  ${help}` : line);
      } else {
        // Deployed logs keep one greppable prefix: `void project logs --filter "CSP report"`.
        const mode = report.reportOnly ? ' (report-only)' : '';
        write(`CSP report${mode}: ${report.directive} blocked ${report.blocked} on ${route}`);
      }
    }
    return new Response(null, { status: 204 });
  };
}
