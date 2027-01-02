import {
  apiPath,
  CloudflareApiError,
  CloudflareApiTimeoutError,
} from '@void/deploy-cloudflare/api';
import type { CloudflareApi, CloudflareApiMethod } from '@void/deploy-cloudflare/api';
import {
  isPlatformAccessIdentityRule,
  platformAccessDefaultDenyApplies,
  platformAccessHasHealthOverride,
  platformAccessHostnameMatches,
  platformAccessHasEveryonePolicy,
} from '@void/platform';
import { platformCloudflareApi } from '../cloudflare-client.ts';
import type { ApiEnv } from '../env.ts';
import { cfFetch, CF_API_BASE } from '../provisioning/cloudflare-api.ts';
import type { ManagedAccessApplication } from './configuration.ts';

type ObjectValue = Record<string, unknown>;

/** The largest page the Access applications list accepts. */
const APPLICATIONS_PAGE_SIZE = 1000;
/** Bound the inventory even if the provider never returns a short page. */
const MAX_APPLICATIONS = 20_000;

/** Zero Trust reads time out sooner than the platform's other Cloudflare calls. */
const ZERO_TRUST_DEADLINE_MS = 30_000;

export class ZeroTrustCloudflareError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ZeroTrustCloudflareError';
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

export type AccessApplicationSpec = Readonly<{
  name: string;
  destinations: ReadonlyArray<string>;
  /** Exact dispatch health hostname whose `/health` path skips Access. */
  publicHealthHostname?: string;
  allowedIdentityProviderIds?: ReadonlyArray<string>;
  policies: ReadonlyArray<ObjectValue>;
  /** Access Managed OAuth for MCP and CLI clients. `undefined` leaves the setting unmanaged. */
  managedOAuth?: boolean;
}>;

const PUBLIC_HEALTH_OVERRIDES = [{ behavior: 'public', path_pattern: '/health' }];

const MANAGED_OAUTH_CONFIGURATION = {
  enabled: true,
  dynamic_client_registration: {
    enabled: true,
    allow_any_on_localhost: true,
    allow_any_on_loopback: true,
  },
  grant: { access_token_lifetime: '15m', session_duration: '336h' },
};

/** Cloudflare treats a present configuration without `enabled` as enabled. */
function managedOAuthEnabled(application: ObjectValue | null): boolean {
  const configuration = application?.oauth_configuration;
  return (
    !!configuration &&
    typeof configuration === 'object' &&
    (configuration as ObjectValue).enabled !== false
  );
}

function specDestinations(spec: AccessApplicationSpec): ReadonlyArray<string> {
  return [
    ...new Set([
      ...spec.destinations,
      ...(spec.publicHealthHostname ? [spec.publicHealthHostname] : []),
    ]),
  ];
}

/**
 * Compare destinations and their public path overrides. Only the exact health
 * hostname may carry one, so a widened or stripped override counts as drift.
 */
function sameDestinations(
  application: ObjectValue,
  expectedDestinations: ReadonlyArray<string>,
  publicHealthHostname?: string,
): boolean {
  const actual = [...destinationList(application)].sort();
  const expected = [...new Set(expectedDestinations)].sort();
  if (
    actual.length !== expected.length ||
    !expected.every((destination, index) => destination === actual[index])
  ) {
    return false;
  }
  let healthOverride = false;
  for (const value of Array.isArray(application.destinations) ? application.destinations : []) {
    const destination = object(value, 'Access application destination');
    const overrides = JSON.stringify(
      (Array.isArray(destination.overrides) ? destination.overrides : []).map((entry) => {
        const override = object(entry, 'Access destination override');
        return { behavior: override.behavior, path_pattern: override.path_pattern };
      }),
    );
    if (
      destination.uri === publicHealthHostname &&
      overrides === JSON.stringify(PUBLIC_HEALTH_OVERRIDES)
    ) {
      healthOverride = true;
    } else if (overrides !== '[]') {
      return false;
    }
  }
  return !publicHealthHostname || healthOverride;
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
 * Whether visitors sign in: the selected company policies are referenced by ID, while Void's own
 * Bypass and Deny ones are inline.
 */
function asksForSignIn(spec: AccessApplicationSpec): boolean {
  return spec.policies.some((policy) => typeof policy.id === 'string');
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
    // Cloudflare defaults it on; only an explicit false (a dashboard change) is drift.
    application.http_only_cookie_attribute === false ||
    // Its default is `none`, so a missing value is drift. `strict` is too: Access's own sign-in
    // redirects can loop with it.
    (asksForSignIn(spec) && application.same_site_cookie_attribute !== 'lax') ||
    !sameDestinations(application, specDestinations(spec), spec.publicHealthHostname) ||
    idpsDrifted ||
    !samePolicies(application.policies, spec.policies) ||
    (spec.managedOAuth !== undefined && managedOAuthEnabled(application) !== spec.managedOAuth)
  );
}

export class ZeroTrustCloudflareClient {
  readonly #api: CloudflareApi;
  readonly #base: string;

  constructor(
    accountId: string,
    token: string,
    fetcher: typeof fetch = (input, options) => fetch(input, options),
  ) {
    // Never follow a redirect with the token: answer a 3xx as the failure it is.
    this.#api = platformCloudflareApi(token, {
      fetch: (input, options) => fetcher(input, { ...options, redirect: 'manual' }),
      deadlineMs: ZERO_TRUST_DEADLINE_MS,
    });
    this.#base = apiPath`/accounts/${accountId}/access`;
  }

  private async request<T>(
    path: string,
    init: Readonly<{ method?: CloudflareApiMethod; json?: unknown }> = {},
  ): Promise<T> {
    let result: T | undefined;
    try {
      result = await this.#api.request<T | undefined>(
        init.method ?? 'GET',
        `${this.#base}/${path.replace(/^\/+/, '')}`,
        {
          headers: { Accept: 'application/json' },
          ...(init.json === undefined ? {} : { json: init.json }),
        },
      );
    } catch (error) {
      if (error instanceof CloudflareApiTimeoutError) {
        // Callers treat a timeout as an outage of the whole provider, as they do fetch's own.
        throw new DOMException(error.message, 'TimeoutError');
      }
      if (!(error instanceof CloudflareApiError)) {
        throw error;
      }
      const detail =
        error.messages.map((entry) => entry.message).join(', ') || `HTTP ${error.status}`;
      throw new ZeroTrustCloudflareError(
        `Cloudflare Zero Trust API error: ${detail} (HTTP ${error.status}).`,
        error.status,
      );
    }
    if (result === undefined) {
      throw new ZeroTrustCloudflareError(
        'Cloudflare Zero Trust API error: the response has no result.',
        200,
      );
    }
    return result;
  }

  async getOrganization(): Promise<{ teamDomain: string }> {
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
    return { teamDomain };
  }

  async validateSelection(input: {
    identityProviderIds: ReadonlyArray<string>;
    policyIds: ReadonlyArray<string>;
  }): Promise<{ teamDomain: string }> {
    const [{ teamDomain }, ...providers] = await Promise.all([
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
    return { teamDomain };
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

  private applicationBody(spec: AccessApplicationSpec, current: ObjectValue | null) {
    const destinations = specDestinations(spec);
    if (destinations.length < 1 || destinations.length > 100) {
      throw new Error('An Access application needs between 1 and 100 destinations.');
    }
    return {
      name: spec.name,
      type: 'self_hosted',
      domain: destinations[0],
      destinations: destinations.map((uri) =>
        uri === spec.publicHealthHostname
          ? { type: 'public', uri, overrides: PUBLIC_HEALTH_OVERRIDES }
          : { type: 'public', uri },
      ),
      session_duration: '12h',
      // A project's own scripts must not read the Access token: it is valid on every project
      // behind the same application.
      http_only_cookie_attribute: true,
      ...(asksForSignIn(spec) ? { same_site_cookie_attribute: 'lax' } : {}),
      ...(spec.allowedIdentityProviderIds
        ? {
            allowed_idps: [...spec.allowedIdentityProviderIds],
            auto_redirect_to_identity: spec.allowedIdentityProviderIds.length === 1,
          }
        : {}),
      ...(spec.managedOAuth
        ? { oauth_configuration: MANAGED_OAUTH_CONFIGURATION }
        : spec.managedOAuth === false && managedOAuthEnabled(current)
          ? { oauth_configuration: { enabled: false } }
          : spec.managedOAuth === undefined && current?.oauth_configuration
            ? { oauth_configuration: current.oauth_configuration }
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
    // The health hostname serves no project, so project routing never lists it.
    const expectedDestinations = [...new Set(spec.destinations)].sort();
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

  /** An independently owned hostname override keeps serving health even after disable. */
  private async resolveHealthDestination(
    spec: AccessApplicationSpec,
    current: ObjectValue | null,
    inventory?: Map<string, ObjectValue>,
  ): Promise<AccessApplicationSpec> {
    const hostname = spec.publicHealthHostname;
    if (!hostname || (current && destinationList(current).includes(hostname))) {
      return spec;
    }
    for (const candidate of (inventory ?? (await this.applications())).values()) {
      if (candidate.name === spec.name || !destinationList(candidate).includes(hostname)) {
        continue;
      }
      const existing = await this.application(text(candidate.id, 'application id'));
      if (existing && platformAccessHasHealthOverride(existing, hostname)) {
        return { ...spec, publicHealthHostname: undefined };
      }
      throw new Error(
        `Configure an exact /health public path override on the existing Access application for ${hostname}.`,
      );
    }
    return spec;
  }

  async ensureApplication(
    spec: AccessApplicationSpec,
    current?: Readonly<{ id?: string | null; name?: string | null }>,
    /** `beforeCreate` runs when no application is found, before the create request. */
    options: Readonly<{ beforeCreate?: () => Promise<void> }> = {},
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
    spec = await this.resolveHealthDestination(spec, application, inventory);
    const body = this.applicationBody(spec, application);
    if (application) {
      const id = text(application.id, 'application id');
      application = object(
        await this.request(`apps/${encodeURIComponent(id)}`, {
          method: 'PUT',
          json: body,
        }),
        'updated Access application',
      );
      if (text(application.id, 'application id') !== id) {
        throw new Error('Cloudflare returned a different Access application id.');
      }
    } else {
      await options.beforeCreate?.();
      application = object(
        await this.request('apps', { method: 'POST', json: body }),
        'created Access application',
      );
      const id = text(application.id, 'application id');
      if (inventory?.has(id)) {
        throw new Error('Cloudflare reused an existing Access application id.');
      }
    }
    return this.verifyApplication(application, spec);
  }

  /** Update an application Void recorded, or answer null when it doesn't exist. */
  async updateApplication(
    spec: AccessApplicationSpec,
    current: Readonly<{ id: string | null; name: string | null }>,
  ): Promise<ManagedAccessApplication | null> {
    const { application } = await this.locateOwnedApplication(current.id, current.name);
    return application
      ? this.ensureApplication(spec, {
          id: text(application.id, 'application id'),
          name: current.name,
        })
      : null;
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
          applicationConfigurationDrift(
            current,
            await this.resolveHealthDestination(spec, current),
          ),
      };
    } catch (error) {
      if (error instanceof ZeroTrustCloudflareError && error.status === 404) {
        return { present: false, drifted: true };
      }
      throw error;
    }
  }

  /** Check what will serve dispatch after the project-owned applications are removed. */
  async healthSurvivesDisable(
    hostname: string,
    removedNames: ReadonlyArray<string | null>,
    env: Pick<ApiEnv['Bindings'], 'CF_ACCOUNT_ID' | 'CF_API_TOKEN' | 'DISPATCH_WORKER_NAME'>,
  ): Promise<boolean> {
    const path = hostname + '/health';
    const apps = [...(await this.applications()).values()];
    const beingRemoved = (app: ObjectValue) =>
      typeof app.name === 'string' && removedNames.includes(app.name);
    // If creation never succeeded or the provider already removed the app,
    // cleaning up its checkpoint cannot remove a working health exception.
    const removed = await Promise.all(
      apps.flatMap((app) =>
        beingRemoved(app) ? [this.application(text(app.id, 'application id'))] : [],
      ),
    );
    if (
      !removed.some(
        (app) =>
          app &&
          beingRemoved(app) &&
          destinationList(app).some((uri) => uri === path || uri === hostname),
      )
    ) {
      return true;
    }
    const inventory = apps.filter((app) => !beingRemoved(app));
    // The more specific path application takes precedence over a hostname application.
    const paths = inventory.filter((app) => destinationList(app).includes(path));
    const candidates = paths.length
      ? paths
      : inventory.filter((app) => destinationList(app).includes(hostname));
    if (candidates.length === 1) {
      const app = await this.application(text(candidates[0].id, 'application id'));
      if (
        app?.type === 'self_hosted' &&
        typeof app.name === 'string' &&
        !removedNames.includes(app.name)
      ) {
        if (!paths.length && platformAccessHasHealthOverride(app, hostname)) {
          return true;
        }
        if (paths.length && destinationList(app).includes(path)) {
          const policies = await this.request<ReadonlyArray<ObjectValue>>(
            `apps/${encodeURIComponent(text(app.id, 'application id'))}/policies?page=1&per_page=2`,
          );
          if (platformAccessHasEveryonePolicy(policies, 'bypass')) {
            return true;
          }
        }
      }
    }
    if (!candidates.length) {
      const organization = object(await this.request('organizations'), 'Access organization');
      const destinations = inventory.flatMap((app) =>
        Array.isArray(app.destinations)
          ? app.destinations.map((entry) => object(entry, 'Access destination'))
          : [],
      );
      const covered =
        platformAccessDefaultDenyApplies(organization, hostname) ||
        inventory.some((app) =>
          destinationList(app).some((uri) =>
            platformAccessHostnameMatches(uri.replace(/\/\*?$/, ''), hostname),
          ),
        ) ||
        destinations.some((entry) => entry.type === 'all_workers');
      if (!covered) {
        const workers = destinations.filter((entry) => entry.type === 'worker');
        if (!workers.length) {
          return true;
        }
        if (env.DISPATCH_WORKER_NAME) {
          const worker = await cfFetch<{ id: string }>(
            `${CF_API_BASE}/${encodeURIComponent(env.CF_ACCOUNT_ID)}/workers/workers/${encodeURIComponent(env.DISPATCH_WORKER_NAME)}`,
            env.CF_API_TOKEN,
          );
          if (!workers.some((entry) => entry.worker_id === text(worker.id, 'dispatch Worker id'))) {
            return true;
          }
        }
      }
    }
    return false;
  }

  async deleteApplication(
    id: string | null | undefined,
    expectedName?: string | null,
  ): Promise<void> {
    if (!id && !expectedName) {
      return;
    }
    const { application } = await this.locateOwnedApplication(id, expectedName);
    if (!application) {
      return;
    }
    const resolvedId = text(application.id, 'application id');
    try {
      await this.request(`apps/${encodeURIComponent(resolvedId)}`, { method: 'DELETE' });
    } catch (error) {
      if (!(error instanceof ZeroTrustCloudflareError && error.status === 404)) {
        throw error;
      }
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
): AccessApplicationSpec {
  return {
    name,
    destinations: [destination],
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
