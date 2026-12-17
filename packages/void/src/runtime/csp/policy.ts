/**
 * Content Security Policy for the `csp` config field: the types apps write, the baseline
 * `csp: true` sends, and the header value Void serializes for each HTML response.
 */

/** CSP directives in Hono `secureHeaders`' camelCase form, such as `scriptSrc` or `frameAncestors`. */
export type CspDirectives = {
  defaultSrc?: ReadonlyArray<string> | undefined;
  scriptSrc?: ReadonlyArray<string> | undefined;
  scriptSrcElem?: ReadonlyArray<string> | undefined;
  scriptSrcAttr?: ReadonlyArray<string> | undefined;
  styleSrc?: ReadonlyArray<string> | undefined;
  styleSrcElem?: ReadonlyArray<string> | undefined;
  styleSrcAttr?: ReadonlyArray<string> | undefined;
  imgSrc?: ReadonlyArray<string> | undefined;
  fontSrc?: ReadonlyArray<string> | undefined;
  connectSrc?: ReadonlyArray<string> | undefined;
  mediaSrc?: ReadonlyArray<string> | undefined;
  objectSrc?: ReadonlyArray<string> | undefined;
  frameSrc?: ReadonlyArray<string> | undefined;
  childSrc?: ReadonlyArray<string> | undefined;
  workerSrc?: ReadonlyArray<string> | undefined;
  manifestSrc?: ReadonlyArray<string> | undefined;
  formAction?: ReadonlyArray<string> | undefined;
  frameAncestors?: ReadonlyArray<string> | undefined;
  baseUri?: ReadonlyArray<string> | undefined;
  sandbox?: ReadonlyArray<string> | undefined;
  upgradeInsecureRequests?: ReadonlyArray<string> | undefined;
  /** Other directives, such as `requireTrustedTypesFor`, pass through as written. */
  [directive: string]: ReadonlyArray<string> | undefined;
};

/** The `csp` field of `void.config.ts`, and the `csp` context variable middleware reads and sets. */
export type CspConfig = {
  /** CSP directives in Hono's camelCase form. Each one you list replaces Void's baseline directive. */
  directives?: CspDirectives | undefined;
  /** Send the policy as `Content-Security-Policy-Report-Only`. Defaults to `false`. */
  reportOnly?: boolean | undefined;
  /**
   * Where browsers send reports: `true` = `'/_void/csp-report'` (default), a path or URL,
   * or `false` for none.
   */
  report?: boolean | string | undefined;
};

/** A policy with the baseline filled in, as `c.get('csp')` returns it. */
export type ResolvedCspConfig = {
  directives: CspDirectives;
  reportOnly: boolean;
  report: boolean | string;
};

/** The built-in endpoint the baseline's `report-uri` points to. */
export const CSP_REPORT_PATH: string = '/_void/csp-report';

/** What `csp: true` sends. A directive the app lists replaces the one here. */
export const CSP_BASELINE: Readonly<Required<Pick<CspDirectives, BaselineDirective>>> = {
  defaultSrc: ["'self'"],
  scriptSrc: ["'self'", "'strict-dynamic'"],
  styleSrc: ["'self'"],
  styleSrcAttr: ["'unsafe-inline'"],
  imgSrc: ["'self'", 'data:', 'blob:'],
  fontSrc: ["'self'"],
  connectSrc: ["'self'"],
  objectSrc: ["'none'"],
  baseUri: ["'none'"],
  frameAncestors: ["'self'"],
};

type BaselineDirective =
  | 'defaultSrc'
  | 'scriptSrc'
  | 'styleSrc'
  | 'styleSrcAttr'
  | 'imgSrc'
  | 'fontSrc'
  | 'connectSrc'
  | 'objectSrc'
  | 'baseUri'
  | 'frameAncestors';

// The header lists these first, in this order; others follow, then the closing group.
const LEADING: ReadonlyArray<string> = [
  'defaultSrc',
  'scriptSrc',
  'scriptSrcElem',
  'scriptSrcAttr',
  'styleSrc',
  'styleSrcElem',
  'styleSrcAttr',
  'imgSrc',
  'fontSrc',
  'connectSrc',
];
const TRAILING: ReadonlyArray<string> = ['objectSrc', 'baseUri', 'frameAncestors'];

// Directives that take the nonce: inline scripts and styles, and module scripts under
// 'strict-dynamic'. An `-elem` directive replaces its fallback for elements, so it needs it too.
const NONCE_DIRECTIVES: ReadonlyArray<string> = [
  'scriptSrc',
  'scriptSrcElem',
  'styleSrc',
  'styleSrcElem',
];
const SCRIPT_DIRECTIVES: ReadonlyArray<string> = ['scriptSrc', 'scriptSrcElem'];

/** A source can't hold whitespace, `;` or `,`: they would end the directive or the policy. */
const VALID_SOURCE = /^[^\s;,]+$/;
const DIRECTIVE_NAME = /^[a-z][A-Za-z]*$/;

/** Turns `frameAncestors` into `frame-ancestors`. */
function kebab(name: string): string {
  return name.replaceAll(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

/**
 * Problems with a policy, as messages. The build fails on any of them for the config; at
 * request time the same checks drop what's invalid with a warning.
 */
export function cspConfigProblems(value: unknown, where = 'csp'): Array<string> {
  if (value === undefined || typeof value === 'boolean') {
    return [];
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return [`${where} must be true, false, or an object with directives, reportOnly and report.`];
  }
  const problems: Array<string> = [];
  const config = value as Record<string, unknown>;
  for (const key of Object.keys(config)) {
    if (key !== 'directives' && key !== 'reportOnly' && key !== 'report') {
      problems.push(
        `${where}.${key} is not a CSP option. Put directives under ${where}.directives.`,
      );
    }
  }
  if (config.reportOnly !== undefined && typeof config.reportOnly !== 'boolean') {
    problems.push(`${where}.reportOnly must be a boolean.`);
  }
  if (
    config.report !== undefined &&
    typeof config.report !== 'boolean' &&
    (typeof config.report !== 'string' || !VALID_SOURCE.test(config.report))
  ) {
    problems.push(`${where}.report must be true, false, or a path or URL without spaces.`);
  }
  const directives = config.directives;
  if (directives === undefined) {
    return problems;
  }
  if (!directives || typeof directives !== 'object' || Array.isArray(directives)) {
    return [...problems, `${where}.directives must be an object.`];
  }
  for (const [name, sources] of Object.entries(directives)) {
    // A directive set to `undefined` is left out, like one the config doesn't list.
    if (sources === undefined) {
      continue;
    }
    const at = `${where}.directives.${name}`;
    if (!DIRECTIVE_NAME.test(name)) {
      problems.push(`${at}: write directive names in camelCase, such as scriptSrc.`);
      continue;
    }
    if (!Array.isArray(sources)) {
      problems.push(`${at} must be an array of sources.`);
      continue;
    }
    for (const source of sources as Array<unknown>) {
      if (typeof source === 'function') {
        problems.push(
          `${at}: remove NONCE from hono/secure-headers. Void adds the nonce to scriptSrc and styleSrc itself.`,
        );
      } else if (typeof source !== 'string' || !VALID_SOURCE.test(source)) {
        problems.push(`${at}: ${JSON.stringify(source)} is not a CSP source.`);
      } else if (/^'nonce-/i.test(source)) {
        problems.push(`${at}: remove ${source}. Void adds the request's nonce itself.`);
      }
    }
  }
  return problems;
}

/** The baseline with the app's policy over it, as `c.get('csp')` returns it. */
export function resolveCspConfig(config: true | CspConfig): ResolvedCspConfig {
  const own = config === true ? {} : config;
  // A directive set to `undefined` leaves the baseline directive in place.
  const listed = Object.entries(own.directives ?? {}).filter(
    ([, sources]) => sources !== undefined,
  );
  return {
    directives: { ...CSP_BASELINE, ...Object.fromEntries(listed) },
    reportOnly: own.reportOnly ?? false,
    report: own.report ?? true,
  };
}

export type CspHeaderOptions = {
  nonce: string;
  /** `'sha256-…'` sources for inline scripts Void builds into pages, such as the Markdown copy button. */
  scriptHashes?: ReadonlyArray<string>;
  /** `void dev`: what Vite's HMR client needs. */
  dev?: boolean;
  /** Called for each source dropped as invalid, such as a value read from settings. */
  onInvalid?: (directive: string, source: unknown) => void;
};

/** The header name and value for a policy. */
export function cspHeader(
  config: CspConfig,
  { nonce, scriptHashes = [], dev = false, onInvalid }: CspHeaderOptions,
): [name: string, value: string] {
  const resolved = resolveCspConfig(config);
  const directives: Record<string, Array<string>> = {};
  for (const [name, sources] of Object.entries(resolved.directives)) {
    if (!sources || !DIRECTIVE_NAME.test(name)) {
      if (sources) {
        onInvalid?.(name, name);
      }
      continue;
    }
    directives[name] = sources.filter((source) => {
      const valid =
        typeof source === 'string' && VALID_SOURCE.test(source) && !/^'nonce-/i.test(source);
      if (!valid) {
        onInvalid?.(name, source);
      }
      return valid;
    });
  }
  for (const name of NONCE_DIRECTIVES) {
    directives[name]?.splice(1, 0, `'nonce-${nonce}'`);
  }
  for (const name of SCRIPT_DIRECTIVES) {
    directives[name]?.push(...scriptHashes.filter((hash) => !directives[name]?.includes(hash)));
  }
  if (dev) {
    // Vite's HMR socket, and the worker its client pings from while reconnecting.
    directives.connectSrc = [
      ...(directives.connectSrc ?? ["'self'"]),
      'ws://localhost:*',
      'ws://127.0.0.1:*',
    ];
    directives.workerSrc = [...(directives.workerSrc ?? ["'self'"]), 'blob:'];
  }
  const names = [
    ...LEADING.filter((name) => name in directives),
    ...Object.keys(directives).filter(
      (name) => !LEADING.includes(name) && !TRAILING.includes(name),
    ),
    ...TRAILING.filter((name) => name in directives),
  ];
  const parts = names.map((name) => {
    const sources = [...new Set(directives[name])];
    // A directive without sources, such as upgradeInsecureRequests: [], stands alone.
    return sources.length > 0 ? `${kebab(name)} ${sources.join(' ')}` : kebab(name);
  });
  // Checked here too, since middleware can set it through c.set('csp') after config validation.
  const report =
    resolved.report === true
      ? CSP_REPORT_PATH
      : resolved.report === false
        ? undefined
        : resolved.report;
  if (report !== undefined && (typeof report !== 'string' || !VALID_SOURCE.test(report))) {
    onInvalid?.('report', report);
  } else if (report !== undefined) {
    parts.push(`report-uri ${report}`);
  }
  return [
    resolved.reportOnly ? 'Content-Security-Policy-Report-Only' : 'Content-Security-Policy',
    parts.join('; '),
  ];
}
