/**
 * Headers that only the Void platform, its installer CLI and the security scanner use. Internal:
 * not covered by semver, like `@void/edge/visit-analytics`. Apps never need these. The trust levels
 * and rules are the same as in `void-headers.ts`.
 */
import type { VoidHeaderSpec } from './void-headers.ts';

export const PlatformHeader = {
  // Credentials.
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
  /** A second name for the build agent's credential, which it also sends as `Authorization`. */
  AgentToken: {
    name: 'X-Agent-Token',
    next: null,
    level: 'credential',
    direction: 'request',
    public: false,
  },
  // Protocol: diagnostics.
  Timeout: { name: 'X-Void-Timeout', level: 'protocol', direction: 'response', public: false },
  StorageError: {
    name: 'X-Void-Storage-Error',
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
} as const;

/** Every platform header. The annotation checks each entry against its level's prefix. */
export const PLATFORM_HEADER_SPECS: ReadonlyArray<VoidHeaderSpec> = Object.values(PlatformHeader);
