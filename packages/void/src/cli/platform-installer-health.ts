import { setTimeout as delay } from 'node:timers/promises';
import { within } from '@void/deploy-core/async';
import { normalizeApplicationDomain, platformHealthHostname } from '@void/platform';
import type { PlatformInstallationManifest } from '@void/platform';
import type { PlatformRuntimeManifest } from '@void/platform/installer';
import { cfAccessHeaders } from '../shared/cf-access.ts';
import { getErrorMessage } from './output.ts';
import {
  isAccessDefaultDeny,
  requestWithAccessPropagation,
} from './platform-access-propagation.ts';
import type { PlatformHealthCheckContext } from './platform-installer-types.ts';
import { platformWorkersDevUrl } from './platform-plan.ts';
import type { PlatformInstallPlan } from './platform-plan.ts';

export class PlatformAccessBlockedError extends Error {
  constructor(url: string, context?: PlatformHealthCheckContext) {
    super(
      context?.accessProtected
        ? [
            'platform: Cloudflare Access blocked a protected platform health check (Default-Deny, error 1050).',
            `Blocked URL: ${url}`,
            'Keep employee Access protection and account-wide Default-Deny enabled.',
            'The reserved dispatch /health endpoint uses a path-only Access exception and still requires Void’s private probe token.',
            'Resume to verify the health exceptions and saved installer credentials.',
            ...(context.resumeCommand ? [`Resume: \`${context.resumeCommand}\``] : []),
            'https://void.cloud/guide/platform/installation/maintenance#cloudflare-access',
          ].join('\n')
        : [
            'platform: Cloudflare Access blocked the platform health checks (Default-Deny, error 1050).',
            `Blocked URL: ${url}`,
            '',
            'To make this test platform publicly reachable:',
            '',
            `1. In ${context ? `account ${JSON.stringify(context.accountName)}` : 'your Cloudflare account'}, open:`,
            '   Zero Trust → Access controls → Applications → Create new application.',
            '2. Choose Self-hosted. When adding destinations, choose Worker and select:',
            `   ${context ? context.workers.join(', ') + '.' : "This installation's API, proxy, and dispatch Workers."}`,
            '3. Add a policy: Action → Bypass; Include → Everyone.',
            context?.resumeCommand
              ? `4. Save the policy and application, then resume:\n\n   \`${context.resumeCommand}\``
              : '4. Save the policy and application, then rerun your platform command.',
            '',
            'This removes Cloudflare Access protection for these Workers.',
            'Void’s own authentication stays enabled. Keep account-wide Default-Deny on.',
            '',
            'For platforms that must remain Access-protected:',
            'https://void.cloud/guide/platform/installation/maintenance#cloudflare-access',
          ].join('\n'),
    );
  }
}

/** Every address that `verifyPlatformHealth()` requests. */
export type PlatformHealthCheckUrls = Readonly<{
  api: string;
  discovery: string;
  proxy: string;
  dispatch: string;
  emailGateway?: string;
}>;

/** The addresses to check after a deployment. A disabled platform gets no health check. */
export function platformHealthCheckUrls(
  plan: PlatformInstallPlan,
  installation: Pick<PlatformInstallationManifest, 'desiredState'>,
  runtime: Pick<PlatformRuntimeManifest, 'artifacts'>,
): PlatformHealthCheckUrls | null {
  if (installation.desiredState === 'disabled') {
    return null;
  }
  const { application, capabilities, resources } = plan.deployment;
  // Project Zero Trust leaves only this application-domain hostname outside Access.
  const dispatchHostname = platformHealthHostname(application);
  const dispatchUrl = dispatchHostname
    ? `https://${dispatchHostname}`
    : platformWorkersDevUrl(plan, resources.dispatchWorker);
  return {
    api: `${plan.apiUrl}/health`,
    discovery: `${plan.apiUrl}/.well-known/void-platform`,
    proxy: `${plan.proxyUrl}/health`,
    dispatch: `${dispatchUrl}/health`,
    ...(runtime.artifacts.emailGateway && capabilities.email
      ? { emailGateway: `${platformWorkersDevUrl(plan, resources.emailGatewayWorker)}/health` }
      : {}),
  };
}

export async function verifyPlatformHealth(
  urls: PlatformHealthCheckUrls,
  installationId: string,
  platformVersion: string,
  usageProtocolVersion: 0 | 1 | 2,
  healthProbeToken: string,
  fetcher: typeof fetch = fetch,
  context?: PlatformHealthCheckContext,
): Promise<void> {
  const controller = new AbortController();
  const { signal } = controller;
  const probe = async (url: string): Promise<Response> => {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        return await fetcher(url, {
          headers: {
            'X-Void-Platform-Probe': healthProbeToken,
            ...cfAccessHeaders(process.env, url),
          },
          // A login redirect must not forward the installation's probe credential.
          redirect: 'manual',
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        });
      } catch (error) {
        signal.throwIfAborted();
        if (attempt === 2) {
          throw new Error(`platform: Health check could not reach ${url} after 3 attempts.`, {
            cause: error,
          });
        }
        await delay(250 * (attempt + 1), undefined, { signal });
      }
    }
  };
  // Parallel probes can encounter the same Access rollout.
  let reportProgress = context?.onProgress;
  const request = async (label: string, url: string, dispatchHealth = false) => {
    const response = await requestWithAccessPropagation(() => probe(url), {
      dispatchHealth,
      onProgress(message) {
        reportProgress?.(message);
        reportProgress = undefined;
      },
      signal,
    });
    if (!response.ok) {
      if (await isAccessDefaultDeny(response)) {
        throw new PlatformAccessBlockedError(url, context);
      }
      throw new Error(`platform: ${label} failed at ${url} (HTTP ${response.status}).`);
    }
    return response;
  };
  // An edge can still serve the previous Worker after Cloudflare confirms activation.
  // Only wait for that exact version of this installation. Keep the other probes running.
  let reportRollout = context?.onProgress;
  const readVersionedHealth = async (label: string, url: string) => {
    const read = async () =>
      (await request(label, url)).json<{
        installationId?: unknown;
        platformVersion?: unknown;
        usageProtocolVersion?: unknown;
        emailProtocolVersion?: unknown;
      } | null>();
    let body = await read();
    const previous = context?.previousVersion;
    const stillPrevious = () =>
      body?.installationId === installationId && body.platformVersion === previous;
    if (!previous || previous === platformVersion || !stillPrevious()) {
      return body;
    }
    reportRollout?.(
      `Waiting for Cloudflare to propagate platform version ${platformVersion} (currently serving ${previous})…`,
    );
    reportRollout = undefined;
    return within(
      {
        ms: 60_000,
        parent: signal,
        reason: () =>
          new Error(
            `platform: ${label} timed out waiting for version ${platformVersion} after 60 seconds. Last observed version: ${previous}.`,
          ),
      },
      async (rollout) => {
        do {
          await delay(2000, undefined, { signal: rollout });
          rollout.throwIfAborted();
          body = await read();
        } while (stillPrevious());
        return body;
      },
    );
  };
  const verifyDiscovery = async () => {
    const body = await readVersionedHealth('Discovery check', urls.discovery);
    if (body?.installationId !== installationId) {
      throw new Error(
        'platform: Deployed API discovery identity does not match this installation.',
      );
    }
    if (body.platformVersion !== platformVersion) {
      throw new Error('platform: Deployed API discovery version does not match this release.');
    }
    if ((body.usageProtocolVersion ?? 0) !== usageProtocolVersion) {
      throw new Error(
        'platform: Deployed API usage protocol does not match this runtime. Traffic remains disabled.',
      );
    }
  };
  const verifyEmailGateway = async (url: string) => {
    const identity = await readVersionedHealth('Email gateway health check', url);
    if (
      identity?.installationId !== installationId ||
      identity.platformVersion !== platformVersion ||
      identity.emailProtocolVersion !== 1
    ) {
      throw new Error(
        'platform: Deployed email gateway identity, version, or protocol does not match this installation.',
      );
    }
  };

  try {
    await Promise.all([
      request('Health check', urls.api),
      verifyDiscovery(),
      request('Proxy health check', urls.proxy),
      request('Dispatch health check', urls.dispatch, true),
      urls.emailGateway ? verifyEmailGateway(urls.emailGateway) : undefined,
    ]);
  } catch (error) {
    controller.abort();
    throw error;
  }
}

export async function verifyPlatformSandboxDrain(
  apiUrl: string,
  healthProbeToken: string,
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  const response = await fetcher(`${apiUrl}/internal/platform/sandbox-drain`, {
    headers: {
      'X-Void-Platform-Probe': healthProbeToken,
      ...cfAccessHeaders(process.env, apiUrl),
    },
    signal: AbortSignal.timeout(30_000),
    redirect: 'manual',
  });
  if (!response.ok) {
    throw new Error(
      `platform: Sandbox drain probe failed at ${apiUrl} (HTTP ${response.status}). Traffic remains disabled.`,
    );
  }
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new Error(
      'platform: Sandbox drain probe did not return its DB-backed protocol v1 document. Traffic remains disabled.',
    );
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(
      'platform: Sandbox drain probe returned an invalid DB-backed protocol v1 document. Traffic remains disabled.',
    );
  }
  const status = value as Record<string, unknown>;
  const validState =
    status.state === 'required' || status.state === 'draining' || status.state === 'complete';
  const validPhase =
    status.phase === null || status.phase === 'deployments' || status.phase === 'resources';
  if (
    status.version !== 1 ||
    !validState ||
    typeof status.complete !== 'boolean' ||
    !validPhase ||
    (status.generation !== null &&
      (typeof status.generation !== 'string' || status.generation.length === 0)) ||
    (status.updatedAt !== null &&
      (typeof status.updatedAt !== 'string' || !Number.isFinite(Date.parse(status.updatedAt)))) ||
    (status.state === 'required' &&
      (status.complete ||
        status.generation !== null ||
        status.updatedAt !== null ||
        status.phase !== null)) ||
    (status.state === 'draining' &&
      (status.complete ||
        typeof status.generation !== 'string' ||
        typeof status.updatedAt !== 'string' ||
        status.phase === null)) ||
    (status.state === 'complete' &&
      (!status.complete ||
        typeof status.generation !== 'string' ||
        typeof status.updatedAt !== 'string' ||
        status.phase === null))
  ) {
    throw new Error(
      'platform: Sandbox drain probe returned an invalid DB-backed protocol v1 document. Traffic remains disabled.',
    );
  }
  return status.state === 'complete';
}

/** The platform didn't respond, or responded with an error that can pass. */
class DeploymentStatusUnavailableError extends Error {
  constructor(
    readonly reason: string,
    options?: ErrorOptions,
  ) {
    super(
      `platform: Deployment execution drain probe failed (${reason}). Keep the current runtime until its durable deployment operations have drained.`,
      options,
    );
  }
}

/** A deployment runs for at most 15 minutes. The API ends one whose Worker was lost after 18. */
const DEPLOYMENT_DRAIN_WAIT_MS = 25 * 60_000;

/**
 * Waits until every deployment that the platform admitted has ended. Admission has to be closed
 * before, so the answer holds until it opens again. One failed request doesn't end a wait that may have
 * taken minutes.
 */
export async function verifyPlatformDeploymentExecutionDrain(
  apiUrl: string,
  healthProbeToken: string,
  installationId: string,
  fetcher: typeof fetch = fetch,
  {
    waitMs = DEPLOYMENT_DRAIN_WAIT_MS,
    pollMs = 2000,
    signal,
    onProgress,
  }: Readonly<{
    waitMs?: number;
    pollMs?: number;
    signal?: AbortSignal;
    onProgress?: (message: string) => void;
  }> = {},
): Promise<void> {
  const endsAt = Date.now() + waitMs;
  for (;;) {
    const pending = await readPendingDeployments(
      apiUrl,
      healthProbeToken,
      installationId,
      fetcher,
      signal,
    ).catch((error: unknown) => {
      if (error instanceof DeploymentStatusUnavailableError && !signal?.aborted) {
        return error;
      }
      throw error;
    });
    if (pending === 0) {
      return;
    }
    let failure: Error;
    let progress: string;
    if (pending instanceof DeploymentStatusUnavailableError) {
      failure = pending;
      progress = `Couldn't check the running deployments (${pending.reason}). Trying again`;
    } else {
      const running = pending === 1 ? '1 deployment' : `${pending} deployments`;
      failure = new Error(
        `platform: ${running} didn't end in time. Nothing changed. Try again later.`,
      );
      progress = `Waiting for ${running} to end. New ones can't start until then`;
    }
    if (Date.now() + pollMs > endsAt) {
      throw failure;
    }
    onProgress?.(progress);
    await delay(pollMs, undefined, { signal });
  }
}

/** How many admitted deployments haven't ended. Throws unless new ones are refused. */
async function readPendingDeployments(
  apiUrl: string,
  healthProbeToken: string,
  installationId: string,
  fetcher: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<number> {
  const response = await fetcher(`${apiUrl}/__void/platform/deployment-execution`, {
    headers: {
      'X-Void-Platform-Probe': healthProbeToken,
      ...cfAccessHeaders(process.env, apiUrl),
    },
    signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
    redirect: 'manual',
  }).catch((error: unknown) => {
    throw new DeploymentStatusUnavailableError(getErrorMessage(error), { cause: error });
  });
  if (response.status === 429 || response.status >= 500) {
    throw new DeploymentStatusUnavailableError(`HTTP ${response.status}`);
  }
  if (!response.ok) {
    throw new Error(
      `platform: Deployment execution drain probe failed (HTTP ${response.status}). Keep the current runtime until its durable deployment operations have drained.`,
    );
  }
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new Error('platform: Deployment execution drain probe returned an invalid document.');
  }
  const status =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  if (
    status?.protocolVersion !== 1 ||
    status.installationId !== installationId ||
    typeof status.admissionClosed !== 'boolean' ||
    !Number.isSafeInteger(status.pendingDeployments) ||
    Number(status.pendingDeployments) < 0
  ) {
    throw new Error('platform: Deployment execution drain probe returned an invalid document.');
  }
  if (!status.admissionClosed) {
    throw new Error('platform: The platform still accepts new deployments. Try again.');
  }
  return Number(status.pendingDeployments);
}

// The Cloudflare permission that each shared email step uses with the runtime
// token: Email Routing DNS and settings need Zone Settings, and the sender
// onboarding needs Email Sending.
const sharedEmailStepPermissions: ReadonlyMap<string, string> = new Map([
  ['routing_enable', 'Zone → Zone Settings → Edit'],
  ['subaddressing_ensure', 'Zone → Zone Settings → Edit'],
  ['inbound_probe', 'Zone → Zone Settings → Edit'],
  ['sending_onboard', 'Account → Email Sending → Edit'],
]);

const code = (value: unknown) =>
  typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(value) ? value : null;

export async function bootstrapPlatformSharedEmail(
  apiUrl: string,
  healthProbeToken: string,
  fetcher: typeof fetch = fetch,
): Promise<string> {
  // One bootstrap request drives several durable PostgreSQL/provider steps.
  // A timeout does not cancel its recorded operation; replay the same endpoint
  // so its idempotency key and step leases reconcile rather than repeat writes.
  const deadline = Date.now() + 5 * 60_000;
  let operationId: string | null = null;
  const timedOut = () =>
    new Error(
      `platform: Shared email bootstrap did not finish within five minutes at ${apiUrl}.${operationId ? ` Operation ${operationId} remains incomplete.` : ''} Traffic remains disabled. Retry the installation's repair or resume command to reconcile the existing email operation.`,
    );
  const waitForProgress = async () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw timedOut();
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, Math.min(1000, remaining));
    });
  };
  let response: Response;
  let value: unknown;
  let status: Record<string, unknown> | null;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw timedOut();
    }
    const signal = AbortSignal.timeout(Math.min(120_000, remaining));
    try {
      response = await fetcher(`${apiUrl}/internal/platform/email-bootstrap`, {
        method: 'POST',
        headers: {
          'X-Void-Platform-Probe': healthProbeToken,
          ...cfAccessHeaders(process.env, apiUrl),
        },
        signal,
        redirect: 'manual',
      });
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
        await waitForProgress();
        continue;
      }
      // oxlint-disable-next-line preserve-caught-error -- Bootstrap errors can include request or response data that should stay out of logs.
      throw new Error(
        `platform: Shared email bootstrap request failed at ${apiUrl}. Traffic remains disabled. Retry the installation's repair or resume command to reconcile the existing email operation.`,
      );
    }
    try {
      value = await response.json();
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
        await waitForProgress();
        continue;
      }
      // oxlint-disable-next-line preserve-caught-error -- Bootstrap errors can include request or response data that should stay out of logs.
      throw new Error(
        `platform: Shared email bootstrap failed at ${apiUrl} (HTTP ${response.status}). Traffic remains disabled.`,
      );
    }
    status =
      value && typeof value === 'object' && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
    const observedOperationId =
      typeof status?.operationId === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(status.operationId)
        ? status.operationId
        : null;
    if (status?.version === 1 && observedOperationId) {
      if (operationId && operationId !== observedOperationId) {
        throw new Error(
          'platform: Shared email bootstrap operation identity changed while waiting. Traffic remains disabled. Inspect the installation before retrying.',
        );
      }
      operationId = observedOperationId;
    }
    if (
      [200, 202, 503].includes(response.status) &&
      status?.version === 1 &&
      status.state === 'incomplete' &&
      observedOperationId &&
      (status.operationStatus === 'pending' || status.operationStatus === 'running') &&
      (status.failureCode === null || status.failureCode === undefined)
    ) {
      await waitForProgress();
      continue;
    }
    break;
  }
  if (
    !response.ok ||
    status?.version !== 1 ||
    status.state !== 'ready' ||
    operationId === null ||
    status.operationId !== operationId ||
    (status.operationStatus !== null &&
      status.operationStatus !== undefined &&
      status.operationStatus !== 'completed') ||
    (status.failureCode !== null && status.failureCode !== undefined)
  ) {
    const operationStatus = code(status?.operationStatus);
    const operationId =
      typeof status?.operationId === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(status.operationId)
        ? status.operationId
        : null;
    const details = operationId
      ? [`Operation ${operationId}: ${operationStatus ?? 'incomplete'}.`]
      : operationStatus
        ? [`Operation status: ${operationStatus}.`]
        : [];
    const currentStep = code(status?.currentStep);
    const failureCode = code(status?.failureCode);
    if (currentStep) {
      details.push(`Step: ${currentStep}.`);
    }
    if (failureCode) {
      details.push(`Failure: ${failureCode}.`);
    }
    let domain: string | null = null;
    if (typeof status?.domain === 'string') {
      try {
        domain = normalizeApplicationDomain(status.domain);
      } catch {
        // Provider bodies are not diagnostic authority; show only a valid domain.
      }
    }
    const inboundStatus = code(status?.inboundStatus);
    if (domain) {
      details.push(`Domain: ${domain}${inboundStatus ? ` (inbound: ${inboundStatus})` : ''}.`);
    }
    const mxDetail = domain
      ? `MX records for ${domain} do not route mail to Cloudflare Email Routing`
      : null;
    const safeDetails = [
      ...(domain
        ? [mxDetail, `enabled explicit Cloudflare email rules conflict with ${domain}`]
        : []),
      'zone catch-all does not point to this ingress',
      'another enabled catch-all owns this zone',
    ];
    if (typeof status?.failureDetail === 'string' && safeDetails.includes(status.failureDetail)) {
      details.push(`${status.failureDetail}.`);
      if (currentStep === 'inbound_probe' && status.failureDetail === mxDetail) {
        details.push(
          `Enable Email Routing for ${domain} in the Cloudflare dashboard, then resume this installation.`,
        );
      }
    } else if (
      failureCode === 'blocked' &&
      currentStep &&
      sharedEmailStepPermissions.has(currentStep)
    ) {
      // A blocked step got a definite 4xx answer, often a missing permission.
      // The API does not return provider text, so name the permission that the
      // step uses.
      const permission = sharedEmailStepPermissions.get(currentStep);
      details.push(
        `This step needs ${permission} on the runtime API token. If the token does not have it, edit the token in the Cloudflare dashboard and add it. The token value stays the same. Or set VOID_PLATFORM_RUNTIME_CLOUDFLARE_API_TOKEN to a token that has it. Then resume this installation.`,
      );
    }
    const detail = details.length ? ` ${details.join(' ')}` : '';
    throw new Error(
      `platform: Shared email bootstrap did not reach inbound readiness at ${apiUrl} (HTTP ${response.status}).${detail} Traffic remains disabled.`,
    );
  }
  return operationId;
}
