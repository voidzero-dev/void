/**
 * Every HTTP header Void sets, reads or forwards, with its trust level. Design record:
 * `platform/meta/design-docs/0103-void-http-headers.md`. Public reference: `docs/reference/headers.md`.
 *
 * The level is visible in the name:
 *
 * - `asserted` (`Void-*`): set only by a Void hop after it verifies the fact. `stripAtVoidEdge`
 *   deletes the prefix and every name an asserted header has had, at dispatch and, where no dispatch
 *   stands in front, at the Void runtime's entry and exit.
 * - `credential` (`X-Void-Auth-*`): carries a secret, which each component in `readBy` checks.
 *   Each reader checks it (`checkVoidCredential`, in constant time) before `stripAtVoidEdge`
 *   deletes the prefix and every credential name under `x-void-` on a hop to app code, so app code
 *   never sees it. `X-Agent-Token`, which only the API reads, may be an app's own header and passes.
 * - `protocol` (`X-Void-*`, and the existing `X-VoidPages*` and `X-ISR-Cache`): sent by anyone,
 *   including Void's own browser code and CLI. Passed through and never trusted on its own.
 * - `standard`: a header Void didn't name, recorded for the rule Void applies to it.
 *
 * This module holds the headers that apps, the SDK runtime and Pages use. Headers only the platform,
 * the installer and the security scanner use are in `@void/edge/platform-headers`.
 *
 * Void's own packages must name these headers through this registry. A test fails on any header name
 * spelled elsewhere, apart from the names its baseline still lists per file. Apps are not affected
 * and read headers as before.
 */

export type VoidHeaderLevel = 'asserted' | 'credential' | 'protocol' | 'standard';

export type VoidHeaderDirection = 'request' | 'response' | 'both';

/** Where dispatch hands an app the stored copy of the page at the path that follows. */
export const STORED_PAGE_PATH = '/__void/stored-page';

/** The Void component that checks a credential. */
export type VoidHeaderReader = 'runtime' | 'dev-server' | 'dispatch' | 'proxy' | 'api';

type LevelSpec<Level extends VoidHeaderLevel, Name extends string> = Readonly<
  {
    level: Level;
    direction: VoidHeaderDirection;
    /** Listed on the public headers reference page. */
    public: boolean;
    /** Older names, still read like this one until Void 2.0. Filled in by the rename phases. */
    legacy?: ReadonlyArray<string> | undefined;
  } & (Level extends 'credential'
    ? {
        /** Each component that checks this secret. It takes the header before anything strips it. */
        readBy: ReadonlyArray<VoidHeaderReader>;
      }
    : { readBy?: undefined }) &
    (
      | { name: Name; next?: undefined }
      | {
          /**
           * Today's wire name, which doesn't fit the level's prefix yet. Credentials that share one
           * name today each carry their own `next`.
           */
          name: string;
          /** The name a later phase of record 0103 moves it to, or `null` when it is removed. */
          next: Name | null;
        }
    )
>;

export type VoidHeaderSpec =
  | LevelSpec<'asserted', `Void-${string}`>
  | LevelSpec<'credential', `X-Void-Auth-${string}`>
  | LevelSpec<
      'protocol',
      `X-Void-${string}` | `x-void-${string}` | `X-VoidPages${string}` | 'x-isr-cache'
    >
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
  // Asserted: dispatch sets these on an app call it delivers (record 0105). The callee's runtime
  // reads them for `getCaller()` and `getAccessIdentity()`.
  /** The callee's project ID, which the runtime compares with its own. */
  CallerTarget: {
    name: 'Void-Caller-Target',
    level: 'asserted',
    direction: 'request',
    public: true,
  },
  /** The caller's name in the callee's `callers`. */
  CallerApp: { name: 'Void-Caller-App', level: 'asserted', direction: 'request', public: true },
  /** How many app calls deep this one is: 1 for a call from a browser request, cron or queue. */
  CallerDepth: {
    name: 'Void-Caller-Depth',
    level: 'asserted',
    direction: 'request',
    public: true,
  },
  /** The person on a call for a person, as dispatch verified them on the caller's request. */
  CallerEmail: {
    name: 'Void-Caller-Email',
    level: 'asserted',
    direction: 'request',
    public: true,
  },
  CallerSub: { name: 'Void-Caller-Sub', level: 'asserted', direction: 'request', public: true },
  /** Percent-encoded, like `Void-Access-Name`. */
  CallerName: { name: 'Void-Caller-Name', level: 'asserted', direction: 'request', public: true },
  /**
   * `void dev` only: the calling dev server's project, which the callee's dev server looks up in its
   * `callers`. Dispatch strips it like every `Void-*` header and never sets it.
   */
  CallerProject: {
    name: 'Void-Caller-Project',
    level: 'asserted',
    direction: 'request',
    public: false,
  },
  /**
   * An `AppCallError` code: dispatch's answer to an app call it refused or couldn't deliver, or
   * `refused` from the callee's own route gate.
   */
  AppError: { name: 'Void-App-Error', level: 'asserted', direction: 'response', public: true },
  /** Dispatch and the static edge Worker, after a rewrite or fallback: `c.originalUrl()`. */
  OriginalUrl: {
    name: 'X-Void-Original-URL',
    next: 'Void-Original-URL',
    level: 'asserted',
    direction: 'request',
    public: false,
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
    name: 'x-void-auth-session',
    next: 'Void-Session',
    level: 'asserted',
    direction: 'request',
    public: false,
  },
  /** The managed app names the sandbox for its platform controller. */
  SandboxId: {
    name: 'x-void-sandbox-id',
    next: 'Void-Sandbox-Id',
    level: 'asserted',
    direction: 'request',
    public: false,
  },
  /** The Worker names the container port for its Sandbox Durable Object. */
  SandboxPort: {
    name: 'x-void-sandbox-port',
    next: 'Void-Sandbox-Port',
    level: 'asserted',
    direction: 'request',
    public: false,
  },
  // `createTestEnv({ rooms: true })` controls its generated local test Worker with these. No Void
  // edge sits in front of that Worker, so they stay protocol headers under their names.
  TestConnection: {
    name: 'x-void-test-connection',
    level: 'protocol',
    direction: 'request',
    public: false,
  },
  TestRoute: {
    name: 'x-void-test-route',
    level: 'protocol',
    direction: 'request',
    public: false,
  },
  TestAuth: {
    name: 'x-void-test-auth',
    level: 'protocol',
    direction: 'request',
    public: false,
  },
  TestError: {
    name: 'x-void-test-error',
    level: 'protocol',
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
  /**
   * The path of the page in a stored copy, when middleware rewrote the request to another one. Only
   * that page may be sent from the copy.
   */
  PagePath: { name: 'Void-Page-Path', level: 'asserted', direction: 'both', public: false },
  /**
   * In a platform's stored copy: the path that a fallback rule led to. Its header rules apply, and not
   * those of the path that the visitor asked for.
   */
  FallbackPath: { name: 'Void-Fallback-Path', level: 'asserted', direction: 'both', public: false },
  /**
   * In a stored copy: the headers that the page set or removed, by name. One with a `+` before it is
   * added to what middleware sets. `*` stands for all of them.
   */
  PageOverrides: {
    name: 'Void-Page-Overrides',
    level: 'asserted',
    direction: 'both',
    public: false,
  },
  /** Dispatch, after a rewrite whose rule names an HTML file: the app sends it under that name. */
  NamedFile: { name: 'Void-Named-File', level: 'asserted', direction: 'request', public: false },
  /**
   * Dispatch hands the app its stored copy of a page as the body of a request, with the copy's headers
   * here. The app answers `used`, or `unused` when middleware or another page answered.
   */
  StoredPage: { name: 'Void-Stored-Page', level: 'asserted', direction: 'both', public: false },
  /**
   * Dispatch asks with `1` which headers are the page's own, before middleware added any. The app
   * answers with a list of them when the page can be stored.
   */
  PageHeaders: { name: 'Void-Page-Headers', level: 'asserted', direction: 'both', public: false },
  /** Admission stamp on shared Cache API entries. */
  SharedCachePolicy: {
    name: 'x-void-shared-cache-policy',
    next: 'Void-Shared-Cache-Policy',
    level: 'asserted',
    direction: 'response',
    public: false,
  },
  /** Legacy page payload. Nothing sets it; a later phase removes the readers that still prefer it. */
  PageData: {
    name: 'x-void-page-data',
    next: null,
    level: 'asserted',
    direction: 'response',
    public: false,
  },
  // Credentials. `x-void-internal` carries several secrets today; each has its own entry and its own
  // `next` name. The API's own uses (`OwnerAuth`, `EmailAuth`) are in `@void/edge/platform-headers`.
  /** The project's `__VOID_PROXY_TOKEN`: platform to project, and proxy to API revalidation. */
  ProjectAuth: {
    name: 'x-void-internal',
    next: 'X-Void-Auth-Project',
    level: 'credential',
    direction: 'request',
    readBy: ['runtime', 'proxy', 'api'],
    public: false,
  },
  /** `CRON_SECRET`, which a scheduler sends to a native framework Worker's `/__void/scheduled`. */
  CronAuth: {
    name: 'x-void-internal',
    next: 'X-Void-Auth-Cron',
    level: 'credential',
    direction: 'request',
    readBy: ['runtime'],
    public: true,
  },
  /**
   * The person grant dispatch adds to a request for a project that calls other apps (record
   * 0105). The runtime takes it before app code runs, and `callApp()` hands it back to dispatch.
   */
  PersonAuth: {
    name: 'X-Void-Auth-Person',
    level: 'credential',
    direction: 'request',
    readBy: ['runtime', 'dispatch'],
    public: false,
  },
  /** The dev server's trigger and inbox token. */
  DevAuth: {
    name: 'x-void-dev-trigger',
    next: 'X-Void-Auth-Dev',
    level: 'credential',
    direction: 'request',
    readBy: ['runtime', 'dev-server'],
    public: true,
  },
  /** The dev server's trigger token again, on a request for one of Vite's modules. */
  DevModuleAuth: {
    name: 'X-Void-Auth-Dev-Module',
    level: 'credential',
    direction: 'request',
    readBy: ['runtime'],
    public: false,
  },
  /** The dev server's restart token. */
  RestartAuth: {
    name: 'x-void-restart',
    next: 'X-Void-Auth-Restart',
    level: 'credential',
    direction: 'request',
    readBy: ['dev-server'],
    public: false,
  },
  // Protocol: Pages client navigation.
  Pages: {
    name: 'X-VoidPages',
    level: 'protocol',
    direction: 'both',
    public: true,
  },
  PagesVersion: {
    name: 'X-VoidPages-Version',
    level: 'protocol',
    direction: 'both',
    public: true,
  },
  PagesBuild: {
    name: 'X-VoidPages-Build',
    level: 'protocol',
    direction: 'both',
    public: false,
  },
  PagesRedirect: {
    name: 'X-VoidPages-Redirect',
    level: 'protocol',
    direction: 'both',
    public: false,
  },
  PagesPreservedQuery: {
    name: 'X-VoidPages-Preserved-Query',
    level: 'protocol',
    direction: 'request',
    public: false,
  },
  PagesActionResult: {
    name: 'X-VoidPages-Action-Result',
    level: 'protocol',
    direction: 'both',
    public: false,
  },
  PagesActionValidation: {
    name: 'X-VoidPages-Action-Validation',
    level: 'protocol',
    direction: 'response',
    public: false,
  },
  PagesFollowup: {
    name: 'X-VoidPages-Followup',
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
  /** `HIT`, `MISS` or `STALE` from ISR. */
  IsrCache: {
    name: 'x-isr-cache',
    level: 'protocol',
    direction: 'response',
    public: false,
  },
  // Protocol: CLI and platform API.
  /** Dev only: a guard header next to the dev server's bearer token. */
  DevAssetRequest: {
    name: 'X-Void-Dev-Asset-Request',
    level: 'protocol',
    direction: 'request',
    public: false,
  },
  /** Dev only: the inbox acknowledges a captured message. */
  EmailInbox: {
    name: 'x-void-email-inbox',
    level: 'protocol',
    direction: 'response',
    public: false,
  },
  /** Remote dev: R2 object metadata. */
  R2Object: { name: 'x-void-r2-object', level: 'protocol', direction: 'response', public: false },
  /** Remote dev: KV value metadata from the deployed Worker's binding handler. */
  KvMetadata: {
    name: 'x-void-kv-metadata',
    level: 'protocol',
    direction: 'response',
    public: false,
  },
  // Protocol: email relay claims, sent under the relay's bearer secret.
  /** The email gateway hands a receipt to a project, which verifies it through the proxy. */
  EmailReceipt: {
    name: 'x-void-email-receipt',
    level: 'protocol',
    direction: 'request',
    public: false,
  },
  EmailRecipient: {
    name: 'x-void-email-recipient',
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
  // Origin-scoped outbound: Void sends an Access service token or user token only to its own origin.
  CfAccessClientId: {
    name: 'CF-Access-Client-Id',
    level: 'standard',
    direction: 'request',
    public: false,
  },
  CfAccessClientSecret: {
    name: 'CF-Access-Client-Secret',
    level: 'standard',
    direction: 'request',
    public: false,
  },
  CfAccessToken: {
    name: 'cf-access-token',
    level: 'standard',
    direction: 'request',
    public: false,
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

/**
 * The lowercase prefix of each level's names. Internal to `@void/edge`: `stripAtVoidEdge` deletes
 * every header under the asserted and credential prefixes, registered or not. Today's credential
 * names sit under the protocol prefix until record 0103 renames them.
 */
export const VOID_HEADER_PREFIX = {
  asserted: 'void-',
  credential: 'x-void-auth-',
  protocol: 'x-void-',
} as const;

/** A credential's registry entry. */
export type VoidCredentialSpec = Extract<VoidHeaderSpec, { level: 'credential' }>;
