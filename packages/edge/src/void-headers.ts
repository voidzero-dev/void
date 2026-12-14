/**
 * Every HTTP header Void sets, reads or forwards, with its trust level. Design record:
 * `platform/meta/design-docs/0103-void-http-headers.md`. Public reference: `docs/reference/headers.md`.
 *
 * The level is visible in the name:
 *
 * - `asserted` (`Void-*`): set only by a Void hop after it verifies the fact. Stripped from every
 *   request entering Void and from every response leaving it.
 * - `credential` (`X-Void-Auth-*`): carries a secret. Its one reader compares it in constant time and
 *   deletes it, so app code never sees it.
 * - `protocol` (`X-Void-*`): sent by anyone, including Void's own browser code and CLI. Passed
 *   through and never trusted on its own.
 * - `standard`: a header Void didn't name, recorded for the rule Void applies to it.
 *
 * Void's own packages must name these headers through this registry. A test fails on any
 * `X-Void-*` or `Void-*` literal elsewhere. Apps are not affected and read headers as before.
 */

export type VoidHeaderLevel = 'asserted' | 'credential' | 'protocol' | 'standard';

export type VoidHeaderDirection = 'request' | 'response' | 'both';

type LevelSpec<Level extends VoidHeaderLevel, Name extends string> = Readonly<
  {
    level: Level;
    direction: VoidHeaderDirection;
    /** Listed on the public headers reference page. */
    public: boolean;
    /** Older names still read and stripped like this one, until Void 2.0. */
    legacy?: ReadonlyArray<string>;
  } & (
    | { name: Name; next?: never }
    | {
        /** Today's wire name, which doesn't fit the level's prefix yet. */
        name: string;
        /** The name a later phase of record 0103 moves it to, or `null` when it is removed. */
        next: Name | null;
      }
  )
>;

export type VoidHeaderSpec =
  | LevelSpec<'asserted', `Void-${string}`>
  | LevelSpec<'credential', `X-Void-Auth-${string}`>
  | LevelSpec<'protocol', `X-Void-${string}`>
  | LevelSpec<'standard', string>;

export const VoidHeader = {
  // Asserted: dispatch sets these after it verifies the visitor's Cloudflare Access token.
  AccessEmail: { name: 'Void-Access-Email', level: 'asserted', direction: 'request', public: true },
  AccessSub: { name: 'Void-Access-Sub', level: 'asserted', direction: 'request', public: true },
  AccessName: { name: 'Void-Access-Name', level: 'asserted', direction: 'request', public: true },
  AccessProject: {
    name: 'Void-Access-Project',
    level: 'asserted',
    direction: 'request',
    public: true,
  },
  AccessAudience: {
    name: 'Void-Access-Audience',
    level: 'asserted',
    direction: 'request',
    public: true,
  },
  /** Dispatch and the static edge Worker, after a rewrite or fallback: `c.originalUrl()`. */
  OriginalUrl: {
    name: 'X-Void-Original-URL',
    next: 'Void-Original-URL',
    level: 'asserted',
    direction: 'request',
    public: true,
  },
  /** Dispatch to the API's private preview route. */
  PreviewUrl: {
    name: 'X-Void-Preview-URL',
    next: 'Void-Preview-URL',
    level: 'asserted',
    direction: 'request',
    public: false,
  },
  /** The Worker hands a session to its WebSocket Durable Object. */
  Session: {
    name: 'X-Void-Auth-Session',
    next: 'Void-Session',
    level: 'asserted',
    direction: 'request',
    public: false,
  },
  /** The Worker names the container port for its Sandbox Durable Object. */
  SandboxPort: {
    name: 'X-Void-Sandbox-Port',
    next: 'Void-Sandbox-Port',
    level: 'asserted',
    direction: 'request',
    public: false,
  },
  // `createTestEnv({ rooms: true })` controls its generated test Worker with these.
  TestConnection: {
    name: 'X-Void-Test-Connection',
    next: 'Void-Test-Connection',
    level: 'asserted',
    direction: 'request',
    public: false,
  },
  TestRoute: {
    name: 'X-Void-Test-Route',
    next: 'Void-Test-Route',
    level: 'asserted',
    direction: 'request',
    public: false,
  },
  TestAuth: {
    name: 'X-Void-Test-Auth',
    next: 'Void-Test-Auth',
    level: 'asserted',
    direction: 'request',
    public: false,
  },
  TestError: {
    name: 'X-Void-Test-Error',
    next: 'Void-Test-Error',
    level: 'asserted',
    direction: 'response',
    public: false,
  },
  /** The runtime tells dispatch that no route matched, so dispatch may fall back. */
  NoMatch: {
    name: 'X-Void-No-Match',
    next: 'Void-No-Match',
    level: 'asserted',
    direction: 'response',
    public: false,
  },
  /** The runtime tells dispatch a file-like path missed, so dispatch may try retained assets. */
  AssetMiss: {
    name: 'X-Void-Asset-Miss',
    next: 'Void-Asset-Miss',
    level: 'asserted',
    direction: 'response',
    public: false,
  },
  /** Admission stamp on shared Cache API entries. */
  SharedCachePolicy: {
    name: 'X-Void-Shared-Cache-Policy',
    next: 'Void-Shared-Cache-Policy',
    level: 'asserted',
    direction: 'response',
    public: false,
  },
  /** Legacy page payload. Nothing sets it; the readers that still prefer it are removed. */
  PageData: {
    name: 'X-Void-Page-Data',
    next: null,
    level: 'asserted',
    direction: 'response',
    public: false,
  },

  // Credentials.
  /** One name for 11 credentials today; split into one `X-Void-Auth-*` header per secret. */
  Internal: {
    name: 'X-Void-Internal',
    next: null,
    level: 'credential',
    direction: 'request',
    public: true,
  },
  /** The proxy's HMAC to the API, bound to route and project. */
  ProxyAuth: {
    name: 'X-Void-Proxy-Internal',
    next: 'X-Void-Auth-Proxy',
    level: 'credential',
    direction: 'request',
    public: false,
  },
  ProbeAuth: {
    name: 'X-Void-Platform-Probe',
    next: 'X-Void-Auth-Probe',
    level: 'credential',
    direction: 'request',
    public: false,
  },
  SetupAuth: {
    name: 'X-Void-Auth-Setup',
    level: 'credential',
    direction: 'request',
    public: false,
  },
  AppAccessAuth: {
    name: 'X-Void-App-Access-Setup',
    next: 'X-Void-Auth-App-Access',
    level: 'credential',
    direction: 'request',
    public: false,
  },
  GitHubIngressProof: {
    name: 'X-Void-GitHub-Ingress-Proof',
    next: 'X-Void-Auth-GitHub-Ingress',
    level: 'credential',
    direction: 'request',
    public: false,
  },
  /** Folded into `X-Void-Auth-GitHub-Ingress` as `t=…,v1=…`. */
  GitHubIngressTimestamp: {
    name: 'X-Void-GitHub-Ingress-Timestamp',
    next: null,
    level: 'credential',
    direction: 'request',
    public: false,
  },
  /** The dev server's trigger and inbox token. */
  DevAuth: {
    name: 'X-Void-Dev-Trigger',
    next: 'X-Void-Auth-Dev',
    level: 'credential',
    direction: 'request',
    public: true,
  },
  RestartAuth: {
    name: 'X-Void-Restart',
    next: 'X-Void-Auth-Restart',
    level: 'credential',
    direction: 'request',
    public: false,
  },
  /** A second name for the build agent's credential, which it also sends as `Authorization`. */
  AgentToken: {
    name: 'X-Agent-Token',
    next: null,
    level: 'credential',
    direction: 'request',
    public: false,
  },

  // Protocol: Pages client navigation.
  Pages: {
    name: 'X-VoidPages',
    next: 'X-Void-Pages',
    level: 'protocol',
    direction: 'both',
    public: true,
  },
  PagesVersion: {
    name: 'X-VoidPages-Version',
    next: 'X-Void-Pages-Version',
    level: 'protocol',
    direction: 'both',
    public: true,
  },
  PagesBuild: {
    name: 'X-VoidPages-Build',
    next: 'X-Void-Pages-Build',
    level: 'protocol',
    direction: 'both',
    public: false,
  },
  PagesRedirect: {
    name: 'X-VoidPages-Redirect',
    next: 'X-Void-Pages-Redirect',
    level: 'protocol',
    direction: 'both',
    public: false,
  },
  PagesPreservedQuery: {
    name: 'X-VoidPages-Preserved-Query',
    next: 'X-Void-Pages-Preserved-Query',
    level: 'protocol',
    direction: 'request',
    public: false,
  },
  PagesActionResult: {
    name: 'X-VoidPages-Action-Result',
    next: 'X-Void-Pages-Action-Result',
    level: 'protocol',
    direction: 'both',
    public: false,
  },
  PagesActionValidation: {
    name: 'X-VoidPages-Action-Validation',
    next: 'X-Void-Pages-Action-Validation',
    level: 'protocol',
    direction: 'response',
    public: false,
  },
  PagesFollowup: {
    name: 'X-VoidPages-Followup',
    next: 'X-Void-Pages-Followup',
    level: 'protocol',
    direction: 'request',
    public: false,
  },
  /** Removed: the prerender context decides instead, so a client can't forge it. */
  PagesPrerender: {
    name: 'X-VoidPages-Prerender',
    next: null,
    level: 'protocol',
    direction: 'request',
    public: false,
  },

  // Protocol: diagnostics.
  /** Dev only: the routing rule that matched. */
  Routing: { name: 'X-Void-Routing', level: 'protocol', direction: 'response', public: true },
  Timeout: { name: 'X-Void-Timeout', level: 'protocol', direction: 'response', public: false },
  StorageError: {
    name: 'X-Void-Storage-Error',
    level: 'protocol',
    direction: 'response',
    public: false,
  },
  /** `HIT`, `MISS` or `STALE` from ISR. */
  Cache: {
    name: 'X-ISR-Cache',
    next: 'X-Void-Cache',
    level: 'protocol',
    direction: 'response',
    public: false,
  },

  // Protocol: CLI and platform API.
  CliVersion: {
    name: 'X-Void-CLI-Version',
    level: 'protocol',
    direction: 'request',
    public: false,
  },
  DeployIdempotencyKey: {
    name: 'X-Void-Deploy-Idempotency-Key',
    level: 'protocol',
    direction: 'request',
    public: true,
  },
  DeploymentId: {
    name: 'X-Void-Deployment-Id',
    level: 'protocol',
    direction: 'response',
    public: false,
  },
  OperatorApiVersion: {
    name: 'X-Void-Operator-Api-Version',
    level: 'protocol',
    direction: 'response',
    public: false,
  },
  AuditId: { name: 'X-Void-Audit-Id', level: 'protocol', direction: 'response', public: false },
  AuditStatus: {
    name: 'X-Void-Audit-Status',
    level: 'protocol',
    direction: 'response',
    public: false,
  },
  /** Dev only: a guard header next to the dev server's bearer token. */
  DevAssetRequest: {
    name: 'X-Void-Dev-Asset-Request',
    level: 'protocol',
    direction: 'request',
    public: false,
  },
  /** Dev only: the inbox acknowledges a captured message. */
  EmailInbox: {
    name: 'X-Void-Email-Inbox',
    level: 'protocol',
    direction: 'response',
    public: false,
  },
  /** Remote dev: R2 object metadata. */
  R2Object: { name: 'X-Void-R2-Object', level: 'protocol', direction: 'response', public: false },

  // Protocol: email relay claims, sent under the relay's bearer secret.
  EmailAccount: {
    name: 'X-Void-Email-Account',
    level: 'protocol',
    direction: 'request',
    public: false,
  },
  EmailZone: { name: 'X-Void-Email-Zone', level: 'protocol', direction: 'request', public: false },
  EmailIngress: {
    name: 'X-Void-Email-Ingress',
    level: 'protocol',
    direction: 'request',
    public: false,
  },
  EmailRequestId: {
    name: 'X-Void-Email-Request-Id',
    level: 'protocol',
    direction: 'request',
    public: false,
  },
  EmailFrom: { name: 'X-Void-Email-From', level: 'protocol', direction: 'request', public: false },
  EmailTo: { name: 'X-Void-Email-To', level: 'protocol', direction: 'request', public: false },
  /** The email gateway hands a receipt to a project, which verifies it through the proxy. */
  EmailReceipt: {
    name: 'X-Void-Email-Receipt',
    level: 'protocol',
    direction: 'request',
    public: false,
  },
  EmailRecipient: {
    name: 'X-Void-Email-Recipient',
    level: 'protocol',
    direction: 'request',
    public: false,
  },
  ProbeChallenge: {
    name: 'X-Void-Probe-Challenge',
    level: 'protocol',
    direction: 'request',
    public: false,
  },
  ProbeGeneration: {
    name: 'X-Void-Probe-Generation',
    level: 'protocol',
    direction: 'request',
    public: false,
  },

  // Protocol: the security scanner and its model proxy.
  ScanSession: {
    name: 'X-Void-Scan-Session',
    level: 'protocol',
    direction: 'request',
    public: false,
  },
  ScanStop: { name: 'X-Void-Scan-Stop', level: 'protocol', direction: 'response', public: false },
  ScanBudgetLeft: {
    name: 'X-Void-Scan-Budget-Left',
    level: 'protocol',
    direction: 'response',
    public: false,
  },
  ScanWrapUp: {
    name: 'X-Void-Scan-Wrap-Up',
    level: 'protocol',
    direction: 'response',
    public: false,
  },
  Copy: { name: 'X-Void-Copy', level: 'protocol', direction: 'both', public: false },
  CopyGuard: { name: 'X-Void-Copy-Guard', level: 'protocol', direction: 'request', public: false },
  CopyBlocked: {
    name: 'X-Void-Copy-Blocked',
    level: 'protocol',
    direction: 'response',
    public: false,
  },
  CopyStub: { name: 'X-Void-Copy-Stub', level: 'protocol', direction: 'response', public: false },

  // Protocol: outbound security webhooks. Customers verify these names; Void never reads them.
  WebhookEvent: { name: 'X-Void-Event', level: 'protocol', direction: 'request', public: true },
  WebhookDelivery: {
    name: 'X-Void-Delivery',
    level: 'protocol',
    direction: 'request',
    public: true,
  },
  WebhookSignature: {
    name: 'X-Void-Signature',
    level: 'protocol',
    direction: 'request',
    public: true,
  },

  /** A fixed value any client can send; dispatch health moves to the probe credential. */
  HealthCheck: {
    name: 'X-Health-Check',
    next: null,
    level: 'protocol',
    direction: 'request',
    public: false,
  },

  // Standard headers whose trust matters to Void.
  /** `prefetch` from Void's client. An untrusted hint: `c.isPrefetch()`. */
  Purpose: { name: 'Purpose', level: 'standard', direction: 'request', public: true },
  /** Browser prefetch hint, used only to leave prefetches out of page views. */
  SecPurpose: { name: 'Sec-Purpose', level: 'standard', direction: 'request', public: false },
  /** Verified wherever read; dispatch keeps it from project Workers (record 0102). */
  CfAccessJwtAssertion: {
    name: 'Cf-Access-Jwt-Assertion',
    level: 'standard',
    direction: 'request',
    public: true,
  },
  /** Unsigned, so Void never reads it. */
  CfAccessAuthenticatedUserEmail: {
    name: 'Cf-Access-Authenticated-User-Email',
    level: 'standard',
    direction: 'request',
    public: false,
  },
  /** Set by Cloudflare, which overwrites any client value. */
  CfConnectingIp: {
    name: 'CF-Connecting-IP',
    level: 'standard',
    direction: 'request',
    public: false,
  },
  /** Any client can pin a Worker version that is part of the current deployment. */
  WorkersVersionOverrides: {
    name: 'Cloudflare-Workers-Version-Overrides',
    level: 'standard',
    direction: 'request',
    public: false,
  },
  /** An app response header that sets the ISR lifetime. */
  Revalidate: { name: 'x-revalidate', level: 'standard', direction: 'response', public: true },
} as const;

/** Every registered header. The annotation also checks each entry against its level's prefix. */
export const VOID_HEADER_SPECS: ReadonlyArray<VoidHeaderSpec> = Object.values(VoidHeader);

/**
 * A plain-text deploy binding. Only a platform whose dispatch runs `stripAtVoidEdge` deploys it, so
 * a Worker without it strips `Void-*` headers itself when a request arrives.
 */
export const HEADER_BOUNDARY_BINDING = '__VOID_HEADER_BOUNDARY';

const ASSERTED_PREFIX = 'void-';
const CREDENTIAL_PREFIX = 'x-void-auth-';

function specNames(spec: VoidHeaderSpec): Array<string> {
  return [spec.name, ...(spec.next ? [spec.next] : []), ...(spec.legacy ?? [])].map((name) =>
    name.toLowerCase(),
  );
}

function assertedNames(direction: 'request' | 'response'): ReadonlySet<string> {
  return new Set(
    VOID_HEADER_SPECS.flatMap((spec) =>
      spec.level === 'asserted' && (spec.direction === direction || spec.direction === 'both')
        ? specNames(spec)
        : [],
    ),
  );
}

const ASSERTED_REQUEST_NAMES = assertedNames('request');
const ASSERTED_RESPONSE_NAMES = assertedNames('response');

/**
 * Whether a Void edge deletes this header from a request entering Void (`'request'`) or a response
 * leaving it (`'response'`): every `Void-*` header, every name an asserted header has had and, on
 * requests, every `X-Void-Auth-*` header.
 */
export function isVoidEdgeHeader(name: string, direction: 'request' | 'response'): boolean {
  const lower = name.toLowerCase();
  if (lower.startsWith(ASSERTED_PREFIX)) {
    return true;
  }
  if (direction === 'request') {
    return lower.startsWith(CREDENTIAL_PREFIX) || ASSERTED_REQUEST_NAMES.has(lower);
  }
  return ASSERTED_RESPONSE_NAMES.has(lower);
}

/**
 * Deletes every header a client or app could use to forge something a Void hop asserts. Mutates
 * `headers`, which must be writable. Returns whether it deleted anything.
 */
export function stripAtVoidEdge(headers: Headers, direction: 'request' | 'response'): boolean {
  // Collected first: deleting while iterating Headers skips entries.
  const names = [...headers.keys()].filter((name) => isVoidEdgeHeader(name, direction));
  for (const name of names) {
    headers.delete(name);
  }
  return names.length > 0;
}

/**
 * `stripAtVoidEdge` for an incoming request, whose headers are immutable. Returns the same request
 * when it carries nothing to strip.
 */
export function stripRequestAtVoidEdge(request: Request): Request {
  const headers = new Headers(request.headers);
  return stripAtVoidEdge(headers, 'request') ? new Request(request, { headers }) : request;
}
