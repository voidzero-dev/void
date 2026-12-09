import {
  extractAccessPublicDestinations,
  formatManualPublicPathOverrideInstructions,
  isPlatformAccessIdentityRule,
  platformHealthPublicDestination,
  sameAccessPublicDestinations,
} from '@void/platform';
import type { AccessPublicDestination } from '@void/platform';
import type { ManagedAccessApplication } from './configuration.ts';

type ObjectValue = Record<string, unknown>;

/** The largest page the Access applications list accepts. */
const APPLICATIONS_PAGE_SIZE = 1000;
/** Bound the inventory even if the provider never returns a short page. */
const MAX_APPLICATIONS = 20_000;

type CloudflareEnvelope<T> = Readonly<{
  success?: boolean;
  result?: T;
  errors?: ReadonlyArray<{ code?: number; message?: string }>;
}>;

export class ZeroTrustCloudflareError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ZeroTrustCloudflareError';
  }
}

export class ZeroTrustPublicPathOverrideUnsupportedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ZeroTrustPublicPathOverrideUnsupportedError';
  }
}

function object(value: unknown, label: string): ObjectValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Cloudflare returned an invalid ${label}.`);
  }
  return value as ObjectValue;
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value || value.length > 8192) {
    throw new Error(`Cloudflare did not return ${label}.`);
  }
  return value;
}

/**
 * Saved selections are checked again on every reconcile and domain change, so
 * project Zero Trust keeps accepting every login method rule it accepted before.
 * A stricter check here would stop running installations.
 */
const anyLoginMethod = (): boolean => true;

function destinationList(application: ObjectValue): ReadonlyArray<string> {
  const destinations = Array.isArray(application.destinations) ? application.destinations : [];
  return [
    ...(typeof application.domain === 'string' ? [application.domain] : []),
    ...destinations.flatMap((value) => {
      const destination = object(value, 'Access application destination');
      return destination.type === 'public' && typeof destination.uri === 'string'
        ? [destination.uri]
        : [];
    }),
  ].filter((value, index, all) => all.indexOf(value) === index);
}

export type AccessApplicationDestinationInput = string | AccessPublicDestination;

export type AccessApplicationSpec = Readonly<{
  name: string;
  destinations: ReadonlyArray<AccessApplicationDestinationInput>;
  allowedIdentityProviderIds?: ReadonlyArray<string>;
  policies: ReadonlyArray<ObjectValue>;
}>;

function normalizeSpecDestinations(
  destinations: ReadonlyArray<AccessApplicationDestinationInput>,
): ReadonlyArray<AccessPublicDestination> {
  const byUri = new Map<string, AccessPublicDestination>();
  for (const entry of destinations) {
    const normalized: AccessPublicDestination =
      typeof entry === 'string'
        ? { type: 'public', uri: entry }
        : {
            type: 'public',
            uri: entry.uri,
            ...(entry.overrides?.length ? { overrides: [...entry.overrides] } : {}),
          };
    const existing = byUri.get(normalized.uri);
    if (!existing) {
      byUri.set(normalized.uri, normalized);
    } else if (
      JSON.stringify(existing.overrides ?? []) !== JSON.stringify(normalized.overrides ?? [])
    ) {
      throw new Error(`Conflicting Access destination definitions for ${normalized.uri}.`);
    }
  }
  return [...byUri.values()];
}

function sameDestinationUrisOnly(
  application: ObjectValue,
  expectedDestinations: ReadonlyArray<AccessPublicDestination>,
): boolean {
  const actual = [...destinationList(application)].sort();
  const expected = [...new Set(expectedDestinations.map((entry) => entry.uri))].sort();
  return (
    actual.length === expected.length &&
    expected.every((destination, index) => destination === actual[index])
  );
}

function sameDestinations(
  application: ObjectValue,
  expectedDestinations: ReadonlyArray<AccessApplicationDestinationInput>,
): boolean {
  // Always compare overrides strictly so unexpected/widened `overrides[]` added to
  // Void-managed wildcard or custom-domain apps are caught as drift even when zero
  // overrides are expected.
  return sameAccessPublicDestinations(application, normalizeSpecDestinations(expectedDestinations));
}

function samePolicies(actualValue: unknown, expected: ReadonlyArray<ObjectValue>): boolean {
  if (!Array.isArray(actualValue) || actualValue.length !== expected.length) {
    return false;
  }
  return expected.every((expectedPolicy, index) => {
    const actualPolicy = object(actualValue[index], 'Access application policy');
    if (actualPolicy.precedence !== expectedPolicy.precedence) {
      return false;
    }
    if (typeof expectedPolicy.id === 'string') {
      return actualPolicy.id === expectedPolicy.id;
    }
    return (
      actualPolicy.decision === expectedPolicy.decision &&
      JSON.stringify(actualPolicy.include) === JSON.stringify(expectedPolicy.include)
    );
  });
}

/**
 * Normalizes expanded policy objects from `GET /access/apps/:id` into valid
 * `PUT /access/apps/:id` payloads so rollback updates are not rejected by
 * read-only GET metadata (`created_at`, `updated_at`, `reusable`, `uid`, etc.).
 */
function normalizeRestorationPolicies(value: unknown): ReadonlyArray<ObjectValue> | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.map((entry, index) => {
    const policy = object(entry, 'Access application policy');
    const precedence = typeof policy.precedence === 'number' ? policy.precedence : index + 1;
    // Reusable policies returned by GET carry `reusable: true` alongside expanded
    // fields; PUT expects only the `{ id, precedence }` reference.
    if (
      typeof policy.id === 'string' &&
      policy.id &&
      (policy.reusable === true || (policy.decision === undefined && policy.include === undefined))
    ) {
      return { id: policy.id, precedence };
    }
    return {
      ...(policy.name !== undefined ? { name: policy.name } : {}),
      ...(policy.decision !== undefined ? { decision: policy.decision } : {}),
      precedence,
      ...(policy.include !== undefined ? { include: policy.include } : {}),
      ...(policy.require !== undefined ? { require: policy.require } : {}),
      ...(policy.exclude !== undefined ? { exclude: policy.exclude } : {}),
      ...(policy.session_duration !== undefined
        ? { session_duration: policy.session_duration }
        : {}),
      ...(policy.purpose_justification_required !== undefined
        ? { purpose_justification_required: policy.purpose_justification_required }
        : {}),
      ...(policy.purpose_justification_prompt !== undefined
        ? { purpose_justification_prompt: policy.purpose_justification_prompt }
        : {}),
      ...(policy.approval_required !== undefined
        ? { approval_required: policy.approval_required }
        : {}),
      ...(policy.approval_groups !== undefined ? { approval_groups: policy.approval_groups } : {}),
    };
  });
}

function restorationBody(previous: ObjectValue) {
  const policies = normalizeRestorationPolicies(previous.policies);
  return {
    name: previous.name,
    type: previous.type ?? 'self_hosted',
    ...(previous.domain !== undefined ? { domain: previous.domain } : {}),
    ...(previous.destinations !== undefined ? { destinations: previous.destinations } : {}),
    ...(previous.session_duration !== undefined
      ? { session_duration: previous.session_duration }
      : {}),
    ...(previous.allowed_idps !== undefined ? { allowed_idps: previous.allowed_idps } : {}),
    ...(previous.auto_redirect_to_identity !== undefined
      ? { auto_redirect_to_identity: previous.auto_redirect_to_identity }
      : {}),
    ...(policies !== undefined ? { policies } : {}),
  };
}

function formatOverrideFailureDetails(destinations: ReadonlyArray<AccessPublicDestination>) {
  return {
    targets: destinations.map((entry) => `${entry.uri}/health`).join(', '),
    instructions: destinations
      .map((entry) => formatManualPublicPathOverrideInstructions(entry.uri))
      .join('\n\n'),
  };
}

function applicationConfigurationDrift(
  application: ObjectValue,
  spec: AccessApplicationSpec,
): boolean {
  const expectedIdps = [...(spec.allowedIdentityProviderIds ?? [])].sort();
  const actualIdps = Array.isArray(application.allowed_idps)
    ? application.allowed_idps.filter((value): value is string => typeof value === 'string').sort()
    : [];
  const idpsDrifted = spec.allowedIdentityProviderIds
    ? actualIdps.length !== expectedIdps.length ||
      !expectedIdps.every((id, index) => id === actualIdps[index]) ||
      application.auto_redirect_to_identity !== (expectedIdps.length === 1)
    : actualIdps.length > 0 || application.auto_redirect_to_identity === true;
  return (
    application.name !== spec.name ||
    application.type !== 'self_hosted' ||
    application.session_duration !== '12h' ||
    !sameDestinations(application, spec.destinations) ||
    idpsDrifted ||
    !samePolicies(application.policies, spec.policies)
  );
}

export class ZeroTrustCloudflareClient {
  readonly #base: string;

  constructor(
    accountId: string,
    private readonly token: string,
    private readonly fetcher: typeof fetch = (input, options) => fetch(input, options),
    apiBase = 'https://api.cloudflare.com/client/v4',
  ) {
    this.#base = `${apiBase.replace(/\/+$/, '')}/accounts/${encodeURIComponent(accountId)}/access`;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const headers = new Headers(init?.headers);
    if (!headers.has('Accept')) {
      headers.set('Accept', 'application/json');
    }
    if (!headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${this.token}`);
    }
    if (init?.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const response = await this.fetcher(`${this.#base}/${path.replace(/^\/+/, '')}`, {
      ...init,
      headers,
      redirect: 'manual',
      signal: init?.signal ?? AbortSignal.timeout(30_000),
    });
    let body: CloudflareEnvelope<T>;
    try {
      body = await response.json<CloudflareEnvelope<T>>();
    } catch {
      throw new ZeroTrustCloudflareError(
        `Cloudflare returned a non-JSON response (HTTP ${response.status}).`,
        response.status,
      );
    }
    if (!response.ok || body.success !== true || body.result === undefined) {
      const detail =
        body.errors
          ?.map((error) => error.message)
          .filter(Boolean)
          .join(', ') || `HTTP ${response.status}`;
      throw new ZeroTrustCloudflareError(
        `Cloudflare Zero Trust API error: ${detail} (HTTP ${response.status}).`,
        response.status,
      );
    }
    return body.result;
  }

  async getOrganization(): Promise<{ teamDomain: string; defaultDeny: boolean }> {
    const organization = object(await this.request('organizations'), 'Access organization');
    const authDomain = text(organization.auth_domain, 'Access team domain');
    const teamDomain = (
      authDomain.startsWith('https://') ? authDomain : `https://${authDomain}`
    ).replace(/\/+$/, '');
    const url = new URL(teamDomain);
    if (
      url.protocol !== 'https:' ||
      !url.hostname.endsWith('.cloudflareaccess.com') ||
      url.origin !== teamDomain
    ) {
      throw new Error('Cloudflare returned an invalid Access team domain.');
    }
    return { teamDomain, defaultDeny: organization.deny_unmatched_requests === true };
  }

  async validateSelection(input: {
    identityProviderIds: ReadonlyArray<string>;
    policyIds: ReadonlyArray<string>;
  }): Promise<{ teamDomain: string; defaultDeny: boolean }> {
    const [{ teamDomain, defaultDeny }, ...providers] = await Promise.all([
      this.getOrganization(),
      ...input.identityProviderIds.map((id) =>
        this.request(`identity_providers/${encodeURIComponent(id)}`),
      ),
    ]);
    for (const [index, provider] of providers.entries()) {
      if (
        text(object(provider, 'identity provider').id, 'identity provider id') !==
        input.identityProviderIds[index]
      ) {
        throw new Error(
          `Cloudflare Access identity provider ${input.identityProviderIds[index]} is unavailable.`,
        );
      }
    }
    const policies = await Promise.all(
      input.policyIds.map((id) =>
        this.request(`policies/${encodeURIComponent(id)}`).then((value) =>
          object(value, 'Access policy'),
        ),
      ),
    );
    await this.verifyCompanyPolicies(policies);
    return { teamDomain, defaultDeny };
  }

  private async verifyCompanyPolicies(policies: ReadonlyArray<ObjectValue>): Promise<void> {
    let allowPolicies = 0;
    const inspectedGroups = new Set<string>();
    const activeGroups = new Set<string>();
    const checkRules = async (value: unknown, depth = 0): Promise<void> => {
      if (value === undefined) {
        return;
      }
      if (!Array.isArray(value) || value.length > 100 || depth > 8) {
        throw new Error('Access policies must contain bounded identity rules.');
      }
      for (const raw of value) {
        const rule = object(raw, 'Access policy rule');
        if (Object.hasOwn(rule, 'everyone') || Object.hasOwn(rule, 'any_valid_service_token')) {
          throw new Error('Access project policies must not allow Everyone or any service token.');
        }
        if (rule.group) {
          const id = text(object(rule.group, 'Access group rule').id, 'Access group id');
          if (activeGroups.has(id)) {
            throw new Error('Access groups contain a recursive membership rule.');
          }
          if (!inspectedGroups.has(id)) {
            if (inspectedGroups.size >= 100) {
              throw new Error('Access group policy exceeds the inspection limit.');
            }
            activeGroups.add(id);
            const group = object(
              await this.request(`groups/${encodeURIComponent(id)}`),
              'Access group',
            );
            await checkRules(group.include, depth + 1);
            await checkRules(group.require, depth + 1);
            if (!Array.isArray(group.include) || group.include.length < 1) {
              throw new Error('Access groups must contain explicit identity rules.');
            }
            const groupHasRequiredIdentity =
              Array.isArray(group.require) &&
              group.require.some((entry) =>
                isPlatformAccessIdentityRule(object(entry, 'Access group rule'), anyLoginMethod),
              );
            if (
              !groupHasRequiredIdentity &&
              !group.include.every((entry) =>
                isPlatformAccessIdentityRule(object(entry, 'Access group rule'), anyLoginMethod),
              )
            ) {
              throw new Error('Access groups must restrict company identities.');
            }
            activeGroups.delete(id);
            inspectedGroups.add(id);
          }
        }
      }
    };
    for (const policy of policies) {
      if (policy.decision === 'bypass' || policy.decision === 'non_identity') {
        throw new Error('Bypass and non-identity policies cannot protect Void projects.');
      }
      if (policy.decision !== 'allow' && policy.decision !== 'deny') {
        throw new Error('Unsupported Cloudflare Access policy decision.');
      }
      if (policy.decision === 'allow') {
        allowPolicies += 1;
        await checkRules(policy.include);
        await checkRules(policy.require);
        const hasRequiredIdentity =
          Array.isArray(policy.require) &&
          policy.require.some((entry) =>
            isPlatformAccessIdentityRule(object(entry, 'Access policy rule'), anyLoginMethod),
          );
        if (
          !Array.isArray(policy.include) ||
          policy.include.length < 1 ||
          (!hasRequiredIdentity &&
            !policy.include.every((entry) =>
              isPlatformAccessIdentityRule(object(entry, 'Access policy rule'), anyLoginMethod),
            ))
        ) {
          throw new Error('Access allow policies must restrict company identities.');
        }
      }
    }
    if (allowPolicies === 0) {
      throw new Error('Select at least one Cloudflare Access allow policy.');
    }
  }

  private applicationBody(spec: AccessApplicationSpec) {
    const destinations = normalizeSpecDestinations(spec.destinations);
    if (destinations.length < 1 || destinations.length > 100) {
      throw new Error('An Access application needs between 1 and 100 destinations.');
    }
    return {
      name: spec.name,
      type: 'self_hosted',
      domain: destinations[0].uri,
      destinations: destinations.map((entry) =>
        entry.overrides?.length
          ? {
              type: 'public',
              uri: entry.uri,
              overrides: entry.overrides.map((override) => ({
                behavior: override.behavior,
                path_pattern: override.path_pattern,
              })),
            }
          : { type: 'public', uri: entry.uri },
      ),
      session_duration: '12h',
      ...(spec.allowedIdentityProviderIds
        ? {
            allowed_idps: [...spec.allowedIdentityProviderIds],
            auto_redirect_to_identity: spec.allowedIdentityProviderIds.length === 1,
          }
        : {}),
      policies: [...spec.policies],
    };
  }

  private async applications(): Promise<Map<string, ObjectValue>> {
    // Name checkpoints can come from another request after any earlier inventory.
    // Always refresh before using a name to recover ownership or establish absence.
    const entries: Array<ObjectValue> = [];
    for (let page = 1; ; page++) {
      const result = await this.request<ReadonlyArray<unknown>>(
        `apps?page=${page}&per_page=${APPLICATIONS_PAGE_SIZE}`,
      );
      if (entries.length + result.length > MAX_APPLICATIONS) {
        throw new Error(
          `Cloudflare Access has more than ${MAX_APPLICATIONS} applications. Void cannot read a complete inventory.`,
        );
      }
      const parsed = result.map((entry) => object(entry, 'Access application'));
      entries.push(...parsed);
      if (parsed.length < APPLICATIONS_PAGE_SIZE) {
        break;
      }
    }
    return new Map(
      entries.map((application) => [text(application.id, 'application id'), application]),
    );
  }

  private async application(id: string): Promise<ObjectValue | null> {
    try {
      const application = object(
        await this.request(`apps/${encodeURIComponent(id)}`),
        'Access application',
      );
      if (text(application.id, 'application id') !== id) {
        throw new Error('Cloudflare returned a different Access application id.');
      }
      return application;
    } catch (error) {
      if (error instanceof ZeroTrustCloudflareError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  private verifyApplication(
    application: ObjectValue,
    spec: AccessApplicationSpec,
  ): ManagedAccessApplication {
    const id = text(application.id, 'application id');
    const normalized = normalizeSpecDestinations(spec.destinations);
    const expectedDestinations = [...new Set(normalized.map((entry) => entry.uri))].sort();
    if (applicationConfigurationDrift(application, spec)) {
      throw new Error('Cloudflare Access did not retain the requested application configuration.');
    }
    return {
      id,
      name: spec.name,
      audience: text(application.aud, 'application audience'),
      destinations: expectedDestinations,
    };
  }

  /**
   * Find the application Void recorded: by id first, then by its Void-owned
   * name. The name carries a random nonce committed before any create, so when
   * the recorded id is gone, the single application holding that name is
   * Void's own replacement whose create response was lost. `inventory` is
   * set when the name lookup ran.
   */
  private async locateOwnedApplication(
    id: string | null | undefined,
    name: string | null | undefined,
  ): Promise<{ application: ObjectValue | null; inventory?: Map<string, ObjectValue> }> {
    const application = id ? await this.application(id) : null;
    if (application) {
      if (name && application.name !== name) {
        throw new Error('The recorded Access application no longer has its Void-owned name.');
      }
      return { application };
    }
    if (!name) {
      return { application: null };
    }
    const inventory = await this.applications();
    const sameName = [...inventory.values()].filter((entry) => entry.name === name);
    if (sameName.length > 1) {
      throw new Error(`Multiple Cloudflare Access applications are named ${name}.`);
    }
    return { application: sameName[0] ?? null, inventory };
  }

  async ensureApplication(
    spec: AccessApplicationSpec,
    current?: Readonly<{ id?: string | null; name?: string | null }>,
  ): Promise<ManagedAccessApplication> {
    if (current?.name && current.name !== spec.name) {
      throw new Error('The recorded Access application no longer has its Void-owned name.');
    }
    let application: ObjectValue | null = null;
    let inventory: Map<string, ObjectValue> | undefined;
    if (current?.id || current?.name) {
      ({ application, inventory } = await this.locateOwnedApplication(current.id, spec.name));
    } else {
      // No recorded creation intent: the name must still be free.
      inventory = await this.applications();
      if ([...inventory.values()].some((entry) => entry.name === spec.name)) {
        throw new Error(
          `A Cloudflare Access application named ${spec.name} exists without a recorded Void creation intent.`,
        );
      }
    }
    const normalizedDestinations = normalizeSpecDestinations(spec.destinations);
    const overrideDestinations = normalizedDestinations.filter((entry) => entry.overrides?.length);
    const hasOverrideDestinations = overrideDestinations.length > 0;
    if (
      hasOverrideDestinations &&
      application &&
      !applicationConfigurationDrift(application, spec)
    ) {
      return this.verifyApplication(application, spec);
    }
    const previousApplication = application;
    const createdNew = !application;
    const body = this.applicationBody(spec);
    try {
      if (application) {
        const id = text(application.id, 'application id');
        application = object(
          await this.request(`apps/${encodeURIComponent(id)}`, {
            method: 'PUT',
            body: JSON.stringify(body),
          }),
          'updated Access application',
        );
        if (text(application.id, 'application id') !== id) {
          throw new Error('Cloudflare returned a different Access application id.');
        }
      } else {
        application = object(
          await this.request('apps', { method: 'POST', body: JSON.stringify(body) }),
          'created Access application',
        );
        const id = text(application.id, 'application id');
        if (inventory?.has(id)) {
          throw new Error('Cloudflare reused an existing Access application id.');
        }
      }
    } catch (error) {
      if (
        hasOverrideDestinations &&
        error instanceof ZeroTrustCloudflareError &&
        (error.status === 400 || error.status === 422) &&
        /\b(?:overrides?|path_pattern)\b|public[\s_-]+path/i.test(error.message)
      ) {
        const { targets, instructions } = formatOverrideFailureDetails(overrideDestinations);
        throw new ZeroTrustPublicPathOverrideUnsupportedError(
          `Cloudflare Access rejected the public path override for ${targets} (${error.message}). Existing Access protection was left unchanged.\n${instructions}`,
          { cause: error },
        );
      }
      throw error;
    }
    if (hasOverrideDestinations) {
      const id = text(application.id, 'application id');
      const verified = await this.application(id);
      if (!verified) {
        throw new Error('Cloudflare Access did not retain the updated application.');
      }
      if (
        !sameAccessPublicDestinations(verified, normalizedDestinations) &&
        sameDestinationUrisOnly(verified, normalizedDestinations)
      ) {
        let cleanupNote = 'Existing Access protection was restored.';
        try {
          if (createdNew) {
            await this.request(`apps/${encodeURIComponent(id)}`, { method: 'DELETE' });
            cleanupNote = 'The newly created Access application was removed.';
          } else if (previousApplication) {
            await this.request(`apps/${encodeURIComponent(id)}`, {
              method: 'PUT',
              body: JSON.stringify(restorationBody(previousApplication)),
            });
          }
        } catch {
          cleanupNote = createdNew
            ? `Failed to automatically remove the newly created Access application (${id}); review it in Cloudflare Access.`
            : `Failed to automatically restore the previous Access application (${id}); review it in Cloudflare Access.`;
        }
        // Pinpoint whichever expected override destination(s) Cloudflare stripped on
        // read-back (e.g. only the new custom domain during `domain set`), falling
        // back to all expected override destinations when none can be isolated.
        const actualDestinations = extractAccessPublicDestinations(verified);
        const missingOverrideDestinations = overrideDestinations.filter((expected) => {
          const matching = actualDestinations.find(
            (actual) => actual.uri.toLowerCase() === expected.uri.toLowerCase(),
          );
          return (
            !matching ||
            !sameAccessPublicDestinations(
              {
                destinations: [
                  { type: 'public', uri: matching.uri, overrides: matching.overrides },
                ],
              },
              [expected],
            )
          );
        });
        const { targets, instructions } = formatOverrideFailureDetails(
          missingOverrideDestinations.length > 0
            ? missingOverrideDestinations
            : overrideDestinations,
        );
        throw new ZeroTrustPublicPathOverrideUnsupportedError(
          `Cloudflare Access did not retain the public path override for ${targets} on read-back. Public path overrides may not be enabled via API on this account. ${cleanupNote}\n${instructions}`,
        );
      }
      application = verified;
    }
    return this.verifyApplication(application, spec);
  }

  /** Verify the dispatch `/health` endpoint directly after retiring a legacy Bypass app. */
  async probeDispatchHealth(
    hostname: string,
    probeToken: string,
    expectedInstallationId?: string,
    options?: Readonly<{ retryDelaysMs?: ReadonlyArray<number> }>,
  ): Promise<void> {
    const url = `https://${hostname}/health`;
    const delays = options?.retryDelaysMs ?? [250, 500, 1000];
    let lastError: Error | undefined;
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      if (attempt > 0) {
        const waitMs = delays[attempt - 1] ?? 0;
        if (waitMs > 0) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, waitMs);
          });
        }
      }
      let response: Response;
      try {
        response = await this.fetcher(url, {
          headers: { 'X-Void-Platform-Probe': probeToken },
          redirect: 'manual',
          signal: AbortSignal.timeout(30_000),
        });
      } catch (error) {
        lastError = new Error(
          `Dispatch health probe at ${url} could not reach dispatch after retiring the legacy Bypass application.`,
          { cause: error },
        );
        continue;
      }
      if (!response.ok) {
        lastError = new Error(
          `Dispatch health probe at ${url} failed after retiring the legacy Bypass application (HTTP ${response.status}). Verify the public path override in Cloudflare Access.`,
        );
        // Retry Access edge-propagation statuses (302/403) and transient 5xx responses.
        if (response.status === 302 || response.status === 403 || response.status >= 500) {
          continue;
        }
        throw lastError;
      }
      let body: { ok?: unknown; installationId?: unknown } | null;
      try {
        body = await response.json<{ ok?: unknown; installationId?: unknown }>();
      } catch {
        throw new Error(
          `Dispatch health probe at ${url} did not return a valid health response after retiring the legacy Bypass application.`,
        );
      }
      if (
        body?.ok !== true ||
        (expectedInstallationId && body.installationId !== expectedInstallationId)
      ) {
        throw new Error(
          `Dispatch health probe at ${url} did not match this installation after retiring the legacy Bypass application.`,
        );
      }
      return;
    }
    throw (
      lastError ??
      new Error(
        `Dispatch health probe at ${url} failed after retiring the legacy Bypass application.`,
      )
    );
  }

  async applicationExists(id: string): Promise<boolean> {
    return (await this.application(id)) !== null;
  }

  async inspectApplication(
    application: ManagedAccessApplication,
    spec: AccessApplicationSpec,
  ): Promise<{
    present: boolean;
    drifted: boolean;
  }> {
    try {
      const current = object(
        await this.request(`apps/${encodeURIComponent(application.id)}`),
        'Access application',
      );
      return {
        present: true,
        drifted:
          current.name !== application.name ||
          current.aud !== application.audience ||
          applicationConfigurationDrift(current, spec),
      };
    } catch (error) {
      if (error instanceof ZeroTrustCloudflareError && error.status === 404) {
        return { present: false, drifted: true };
      }
      throw error;
    }
  }

  /** An installer/operator-owned health exception is verified, never modified or adopted. */
  private async verifyExistingHealthApplication(
    application: ObjectValue,
    hostname: string,
    current?: ManagedAccessApplication,
  ): Promise<ManagedAccessApplication> {
    const id = text(application.id, 'application id');
    const name = text(application.name, 'application name');
    const audience = text(application.aud, 'application audience');
    const destination = `${hostname}/health`;
    if (
      (current && (id !== current.id || name !== current.name || audience !== current.audience)) ||
      application.type !== 'self_hosted' ||
      application.domain !== destination ||
      !sameDestinations(application, [destination]) ||
      (application.destinations !== undefined &&
        (!Array.isArray(application.destinations) ||
          application.destinations.some((entry) => {
            const value = object(entry, 'Access application destination');
            return value.type !== 'public' || value.uri !== destination;
          }))) ||
      (application.target_criteria !== null &&
        application.target_criteria !== undefined &&
        (!Array.isArray(application.target_criteria) || application.target_criteria.length > 0))
    ) {
      throw new Error(
        `The existing Access health application must cover only ${destination} and retain its recorded identity.`,
      );
    }
    // Read policies directly: application inventory may contain only policy references.
    // Two entries are enough to reject anything other than a single exact bypass.
    const policies = await this.request<ReadonlyArray<ObjectValue>>(
      `apps/${encodeURIComponent(id)}/policies?page=1&per_page=2`,
    );
    const policy = policies?.[0];
    if (
      !Array.isArray(policies) ||
      policies.length !== 1 ||
      policy?.decision !== 'bypass' ||
      JSON.stringify(policy.include) !== '[{"everyone":{}}]' ||
      (policy.require !== undefined &&
        (!Array.isArray(policy.require) || policy.require.length > 0)) ||
      (policy.exclude !== undefined &&
        (!Array.isArray(policy.exclude) || policy.exclude.length > 0))
    ) {
      throw new Error(
        `The existing Access policy for ${destination} must remain the reserved health-check exception.`,
      );
    }
    return { id, name, audience, destinations: [destination] };
  }

  async ensureHealthApplication(
    name: string,
    hostname: string,
    current: ManagedAccessApplication | null,
  ): Promise<ManagedAccessApplication> {
    if (current && current.name !== name) {
      const application = await this.application(current.id);
      if (!application) {
        throw new Error(
          'The existing Access health application is missing. Restore it before reconciling project Zero Trust.',
        );
      }
      return this.verifyExistingHealthApplication(application, hostname, current);
    }
    const { application, inventory } = await this.locateOwnedApplication(current?.id, name);
    if (application) {
      return this.ensureApplication(healthCheckApplication(name, hostname), {
        id: text(application.id, 'application id'),
        name,
      });
    }
    if (!inventory) {
      throw new Error('Access application inventory is unavailable.');
    }
    const matches = [...inventory.values()].filter((entry) =>
      destinationList(entry).includes(`${hostname}/health`),
    );
    if (matches.length > 1) {
      throw new Error(
        `Multiple Access applications cover ${hostname}/health. Reconcile them before retrying.`,
      );
    }
    if (matches[0]) {
      const existing = await this.application(text(matches[0].id, 'application id'));
      if (!existing) {
        throw new Error(
          'The existing Access health application disappeared. Inspect Access before retrying.',
        );
      }
      return this.verifyExistingHealthApplication(existing, hostname);
    }
    return this.ensureApplication(healthCheckApplication(name, hostname), { name });
  }

  async inspectHealthApplication(
    current: ManagedAccessApplication,
    managedName: string | null,
    hostname: string,
  ): Promise<{ present: boolean; drifted: boolean }> {
    if (current.name === managedName) {
      return this.inspectApplication(current, healthCheckApplication(current.name, hostname));
    }
    const application = await this.application(current.id);
    if (!application) {
      return { present: false, drifted: true };
    }
    await this.verifyExistingHealthApplication(application, hostname, current);
    return { present: true, drifted: false };
  }

  async deleteApplication(
    id: string | null | undefined,
    expectedName?: string | null,
  ): Promise<boolean> {
    if (!id && !expectedName) {
      return false;
    }
    const { application } = await this.locateOwnedApplication(id, expectedName);
    if (!application) {
      return false;
    }
    const resolvedId = text(application.id, 'application id');
    try {
      await this.request(`apps/${encodeURIComponent(resolvedId)}`, { method: 'DELETE' });
      return true;
    } catch (error) {
      if (!(error instanceof ZeroTrustCloudflareError && error.status === 404)) {
        throw error;
      }
      return false;
    }
  }
}

export function reusablePolicyReferences(policyIds: ReadonlyArray<string>) {
  return policyIds.map((id, index) => ({ id, precedence: index + 1 }));
}

export function bypassPolicy(name: string): ReadonlyArray<ObjectValue> {
  return [
    {
      name,
      decision: 'bypass',
      precedence: 1,
      include: [{ everyone: {} }],
    },
  ];
}

/**
 * The bypass that keeps platform health probes outside project Access. It
 * covers only `/health` (and, as Access matches paths, its subpaths) on the
 * health hostname; every other path there stays under the wildcard application.
 */
function healthCheckApplication(name: string, hostname: string): AccessApplicationSpec {
  return {
    name,
    destinations: [`${hostname}/health`],
    policies: bypassPolicy('Void platform health check'),
  };
}

/** Prove app-management write authority without making an app namespace public. */
export function publicAppManagementDestination(apiUrl: string): string {
  const url = new URL(apiUrl);
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('Public app management requires an HTTPS dispatch origin.');
  }
  return url.host + '/__void/app-access-management';
}

export function publicAppManagementApplication(
  name: string,
  destination: string,
  healthOverrideHostname?: string | null,
): AccessApplicationSpec {
  return {
    name,
    destinations: healthOverrideHostname
      ? [platformHealthPublicDestination(healthOverrideHostname)]
      : [destination],
    policies: [
      {
        name: 'App access management check',
        decision: 'deny',
        precedence: 1,
        include: [{ everyone: {} }],
      },
    ],
  };
}

/**
 * Isolated parent-application spec builder shared by reconcile and drift checks.
 * Keeps wildcard destinations override-free and attaches the exact `/health`
 * override only to the reserved dispatch health hostname when enabled.
 */
export function protectedWildcardApplication(input: {
  name: string;
  wildcardDestinations: ReadonlyArray<string>;
  allowedIdentityProviderIds: ReadonlyArray<string>;
  policyIds: ReadonlyArray<string>;
  healthOverrideHostname?: string | null;
}): AccessApplicationSpec {
  return {
    name: input.name,
    destinations: [
      ...input.wildcardDestinations,
      ...(input.healthOverrideHostname
        ? [platformHealthPublicDestination(input.healthOverrideHostname)]
        : []),
    ],
    allowedIdentityProviderIds: input.allowedIdentityProviderIds,
    policies: reusablePolicyReferences(input.policyIds),
  };
}
