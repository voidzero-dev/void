/**
 * Apply a Worker's triggers from a Wrangler-format config, as `cf workers triggers deploy` did:
 * the workers.dev subdomain, routes, Custom Domains, Cron Triggers, Queue consumers, Workflows
 * and Email Routing rules, then the Worker-wide settings a version upload leaves untouched.
 *
 * A field the config omits is left as it is: no `routes` keeps the routes and Custom Domains, no
 * `triggers.crons` keeps the schedules, and no `addresses` keeps the Email Routing rules.
 */
import type { convertToWranglerConfig } from '@cloudflare/config';
import { cloudflareWorkerSettingsFromSnapshot } from '@void/deploy-cloudflare';
import { CloudflareApiError, apiPath } from '@void/deploy-cloudflare/api';
import type { CloudflareApi } from '@void/deploy-cloudflare/api';
import { deadline, sleep } from '@void/deploy-core/async';

/** A Wrangler config, the format Void writes a version's trigger snapshot in. */
export type WranglerTriggerConfig = ReturnType<typeof convertToWranglerConfig>;
type WorkerRoute = NonNullable<WranglerTriggerConfig['route']>;
type CustomDomainRoute = Extract<WorkerRoute, { custom_domain: boolean }>;
type QueueConsumer = NonNullable<NonNullable<WranglerTriggerConfig['queues']>['consumers']>[number];
type WorkflowDeclaration = {
  name: string;
  class_name: string;
  limits?: unknown;
  concurrency?: unknown;
  schedules?: string | Array<string>;
  default_retention?: unknown;
  jurisdiction?: string;
};

/** cf's request date for the subdomain API, which takes `previews_enabled`. */
const SUBDOMAIN_API_DATE = '2025-08-01';
/** How long Email Routing waits for a just-deployed Worker to appear, and between polls. */
const EMAIL_ROUTING_WAIT_MS = 30_000;
const EMAIL_ROUTING_POLL_MS = 3000;
/** Cloudflare's code for a token that may not use an API, such as one without All Zones. */
const NOT_AUTHORIZED = 10_000;

/** The workers.dev settings of a Worker. `url` is absent when the account has no subdomain. */
type CloudflareWorkerSubdomain = { enabled?: boolean; previews_enabled?: boolean; url?: string };

/** One trigger kind that failed while the others went on, as cf reported partial updates. */
type TriggerFailure = { category: string; resource?: string; error: unknown };

function isCustomDomain(route: WorkerRoute): route is CustomDomainRoute {
  return typeof route !== 'string' && 'custom_domain' in route && route.custom_domain === true;
}

function routePattern(route: WorkerRoute): string {
  return typeof route === 'string' ? route : route.pattern;
}

/** The routes the config manages, or undefined when it leaves them as they are. */
function configuredRoutes(config: WranglerTriggerConfig): Array<WorkerRoute> | undefined {
  if (config.routes !== undefined) {
    return [...config.routes];
  }
  return config.route === undefined ? undefined : [config.route];
}

function failureMessage(error: unknown): string {
  if (error instanceof CloudflareApiError && error.messages.length > 0) {
    return error.messages
      .map(({ code, message }) => (code ? `${message} [code: ${code}]` : message))
      .join('; ');
  }
  return error instanceof Error ? error.message : String(error);
}

async function settle(
  failures: Array<TriggerFailure>,
  category: string,
  run: () => Promise<void>,
  resource?: string,
): Promise<void> {
  try {
    await run();
  } catch (error) {
    failures.push({ category, ...(resource ? { resource } : {}), error });
  }
}

/** The Worker's workers.dev settings, read from the scripts API for a Worker the Workers API lacks. */
async function readWorkerSubdomain(
  api: CloudflareApi,
  accountId: string,
  workerName: string,
  scriptPath: string,
): Promise<CloudflareWorkerSubdomain> {
  try {
    const worker = await api.request<{ subdomain: CloudflareWorkerSubdomain }>(
      'GET',
      apiPath`/accounts/${accountId}/workers/workers/${workerName}`,
    );
    return worker.subdomain;
  } catch (error) {
    if (!(error instanceof CloudflareApiError) || !error.isNotFound()) {
      throw error;
    }
    return await api.request<CloudflareWorkerSubdomain>('GET', `${scriptPath}/subdomain`);
  }
}

/** Whether the account has a workers.dev subdomain, read as cf read it. */
async function accountHasSubdomain(api: CloudflareApi, accountId: string): Promise<boolean> {
  try {
    await api.request('GET', apiPath`/accounts/${accountId}/workers/subdomain`);
    return true;
  } catch (error) {
    if (error instanceof CloudflareApiError && error.codes.includes(10_007)) {
      return false;
    }
    throw error;
  }
}

function onboardingUrl(accountId: string): string {
  return `https://dash.cloudflare.com/${accountId}/workers/onboarding`;
}

/**
 * Publish `workers_dev` when set, otherwise on exactly when there are no routes, as cf decides it.
 * Returns whether workers.dev is wanted, and whether it already had that state, as cf's route
 * ownership check needs.
 */
async function publishSubdomain(
  api: CloudflareApi,
  accountId: string,
  workerName: string,
  scriptPath: string,
  config: WranglerTriggerConfig,
  routes: ReadonlyArray<WorkerRoute> | undefined,
): Promise<{ wanted: boolean; inSync: boolean; current: CloudflareWorkerSubdomain }> {
  const current = await readWorkerSubdomain(api, accountId, workerName, scriptPath);
  // As cf did: a Worker without routes is served on workers.dev unless the config says otherwise.
  const enabled = config.workers_dev ?? (routes === undefined || routes.length === 0);
  if (enabled && current.url === undefined) {
    if (!(await accountHasSubdomain(api, accountId))) {
      throw new Error(
        `You need to register a workers.dev subdomain before publishing to workers.dev. You can either deploy your Worker to one or more routes with \`cloudflare.routes\` in void.config.ts, or register a workers.dev subdomain here:\n${onboardingUrl(accountId)}`,
      );
    }
  }
  await api.request('POST', `${scriptPath}/subdomain`, {
    json: {
      enabled,
      ...(config.preview_urls === undefined ? {} : { previews_enabled: config.preview_urls }),
    },
    headers: { 'Cloudflare-Workers-Script-Api-Date': SUBDOMAIN_API_DATE },
  });
  return { wanted: enabled, inSync: (current.enabled ?? false) === enabled, current };
}

/** The host in a route pattern, as cf reads it. A pattern for every host has none. */
function routePatternHost(pattern: string): string | undefined {
  if (/^(?:https?:\/\/)?\*\//.test(pattern)) {
    return undefined;
  }
  const bare = pattern.replaceAll(/\*(\.)?/g, '');
  try {
    return new URL(/^https?:\/\//.test(bare) ? bare : `http://${bare}`).host;
  } catch {
    return undefined;
  }
}

/** The host a route serves, as cf finds the route's zone: the pattern, then `zone_name`. */
function routeHost(route: WorkerRoute): string | undefined {
  if (typeof route === 'string') {
    return routePatternHost(route);
  }
  return (
    routePatternHost(route.pattern) ??
    ('zone_name' in route ? routePatternHost(route.zone_name) : undefined)
  );
}

/** Find a route's zone as cf did: its `zone_id`, else the closest zone named by its host. */
async function routeZone(
  api: CloudflareApi,
  accountId: string,
  route: WorkerRoute,
  zones: Map<string, Promise<string | null>>,
): Promise<{ id: string; host: string } | undefined> {
  const host = routeHost(route);
  if (!host) {
    return undefined;
  }
  if (typeof route !== 'string' && 'zone_id' in route) {
    return { id: route.zone_id, host };
  }
  const lookup = typeof route !== 'string' && 'zone_name' in route ? route.zone_name : host;
  const labels = lookup.split('.');
  while (labels.length > 1) {
    const name = labels.join('.');
    let zone = zones.get(name);
    if (!zone) {
      zone = api
        .request<Array<{ id: string }>>('GET', '/zones', {
          query: { name, 'account.id': accountId },
        })
        .then((found) => found[0]?.id ?? null);
      zones.set(name, zone);
    }
    const id = await zone;
    if (id) {
      return { id, host };
    }
    labels.shift();
  }
  throw new Error(
    `Could not find zone for \`${lookup}\`. Make sure the domain is set up to be proxied by Cloudflare.\nFor more details, refer to https://developers.cloudflare.com/workers/configuration/routing/routes/#set-up-a-route`,
  );
}

type ZoneRoute = { id?: string; pattern: string; script?: string };

function listZoneRoutes(api: CloudflareApi, zoneId: string): Promise<Array<ZoneRoute>> {
  return api.paginate<ZoneRoute>(apiPath`/zones/${zoneId}/workers/routes`);
}

/** cf's check that no other Worker serves a route this Worker is about to take. */
async function assertRoutesUnassigned(
  api: CloudflareApi,
  accountId: string,
  workerName: string,
  routes: ReadonlyArray<WorkerRoute>,
): Promise<void> {
  const zones = new Map<string, Promise<string | null>>();
  const listed = new Map<string, Promise<Array<ZoneRoute>>>();
  const taken = new Map<string, Array<string>>();
  await Promise.all(
    routes.map(async (route) => {
      const zone = await routeZone(api, accountId, route, zones);
      if (!zone) {
        return;
      }
      let existing = listed.get(zone.id);
      if (!existing) {
        existing = listZoneRoutes(api, zone.id);
        listed.set(zone.id, existing);
      }
      const pattern = routePattern(route);
      for (const entry of await existing) {
        if (entry.pattern === pattern && entry.script && entry.script !== workerName) {
          taken.set(entry.script, [...(taken.get(entry.script) ?? []), pattern]);
        }
      }
    }),
  );
  if (taken.size === 0) {
    return;
  }
  const owners = [...taken]
    .map(
      ([owner, patterns]) =>
        `"${owner}" is already assigned to routes:\n${patterns.map((pattern) => `  - ${pattern}\n`).join('')}`,
    )
    .join('');
  throw new Error(
    `Can't deploy routes that are assigned to another worker.\n${owners}\nUnassign other workers from the routes you want to deploy to, and then try again.\nVisit https://dash.cloudflare.com/${accountId}/workers/overview to unassign a worker from a route.`,
  );
}

/**
 * Set the Worker's routes. A token without All Zones permissions cannot use the account-wide
 * endpoint (10000), so then, as cf did, add each route through its zone instead. That path keeps
 * routes this Worker already has, and refuses a route another Worker serves.
 */
async function publishRoutes(
  api: CloudflareApi,
  accountId: string,
  workerName: string,
  scriptPath: string,
  routes: ReadonlyArray<WorkerRoute>,
): Promise<void> {
  try {
    await api.request('PUT', `${scriptPath}/routes`, {
      json: routes.map((route) => (typeof route === 'string' ? { pattern: route } : route)),
    });
    return;
  } catch (error) {
    if (!(error instanceof CloudflareApiError) || !error.codes.includes(NOT_AUTHORIZED)) {
      throw error;
    }
  }
  const zones = new Map<string, Promise<string | null>>();
  const routeZones = new Map<string, string>();
  const hosts = new Map<string, string>();
  await Promise.all(
    routes.map(async (route) => {
      const zone = await routeZone(api, accountId, route, zones);
      if (zone) {
        routeZones.set(routePattern(route), zone.id);
        hosts.set(zone.id, zone.host);
      }
    }),
  );
  const owners = new Map<string, string | undefined>();
  await Promise.all(
    [...hosts].map(async ([zoneId, host]) => {
      try {
        for (const { pattern, script } of await listZoneRoutes(api, zoneId)) {
          owners.set(pattern, script);
        }
      } catch (error) {
        if (error instanceof CloudflareApiError && error.codes.includes(NOT_AUTHORIZED)) {
          throw new Error(
            `${failureMessage(error)}\nThe API token may not have permission to access the zone "${host}" (${zoneId}).`,
            { cause: error },
          );
        }
        throw error;
      }
    }),
  );
  for (const [pattern, zoneId] of routeZones) {
    if (owners.has(pattern)) {
      const owner = owners.get(pattern);
      if (owner === workerName) {
        continue;
      }
      throw new Error(
        `The route with pattern "${pattern}" is already associated with another worker called "${owner}".`,
      );
    }
    await api.request('POST', apiPath`/zones/${zoneId}/workers/routes`, {
      json: { pattern, script: workerName },
    });
  }
}

async function publishCustomDomains(
  api: CloudflareApi,
  scriptPath: string,
  domains: ReadonlyArray<CustomDomainRoute>,
): Promise<void> {
  // cf takes over an existing origin or DNS record when it cannot ask, as here.
  await api.request('PUT', `${scriptPath}/domains/records`, {
    json: {
      override_scope: true,
      override_existing_origin: true,
      override_existing_dns_record: true,
      origins: domains.map((domain) => ({
        hostname: domain.pattern,
        zone_id: 'zone_id' in domain ? domain.zone_id : undefined,
        zone_name: 'zone_name' in domain ? domain.zone_name : undefined,
        enabled: 'enabled' in domain ? domain.enabled : undefined,
        previews_enabled: 'previews_enabled' in domain ? domain.previews_enabled : undefined,
      })),
    },
  });
}

type CloudflareQueueReply = {
  queue_id: string;
  consumers?: Array<{
    type: string;
    consumer_id?: string;
    script?: string;
    script_name?: string;
    service?: string;
  }>;
};

async function publishQueueConsumer(
  api: CloudflareApi,
  accountId: string,
  workerName: string,
  consumer: QueueConsumer,
): Promise<void> {
  const queueName = consumer.queue;
  const [queue] = await api.request<Array<CloudflareQueueReply>>(
    'GET',
    apiPath`/accounts/${accountId}/queues`,
    { query: { page: 1, name: queueName } },
  );
  if (!queue) {
    throw new Error(`Queue "${queueName}" does not exist.`);
  }
  const timeout = consumer.max_batch_timeout;
  const body = {
    type: 'worker',
    dead_letter_queue: consumer.dead_letter_queue,
    script_name: workerName,
    settings: {
      batch_size: consumer.max_batch_size,
      max_retries: consumer.max_retries,
      max_wait_time_ms: timeout === undefined ? undefined : timeout * 1000,
      max_concurrency: consumer.max_concurrency,
      retry_delay: consumer.retry_delay,
    },
  };
  // A queue lists its consumers with `script`, `script_name` or `service`, by API version.
  const existing = (queue.consumers ?? []).filter(
    (entry) =>
      entry.type === 'worker' &&
      (entry.script ?? entry.script_name ?? entry.service) === workerName,
  );
  if (existing.length > 1) {
    throw new Error(`Queue "${queueName}" has more than one consumer for Worker ${workerName}.`);
  }
  const consumerId = existing[0]?.consumer_id;
  if (consumerId) {
    await api.request(
      'PUT',
      apiPath`/accounts/${accountId}/queues/${queue.queue_id}/consumers/${consumerId}`,
      { json: body },
    );
  } else {
    await api.request('POST', apiPath`/accounts/${accountId}/queues/${queue.queue_id}/consumers`, {
      json: body,
    });
  }
}

/** The Workflows this Worker defines: its own bindings' Workflows, then its Workflow exports. */
function ownedWorkflows(
  config: WranglerTriggerConfig,
  workerName: string,
): Array<WorkflowDeclaration> {
  const workflows = new Map<string, WorkflowDeclaration>();
  for (const entry of config.workflows ?? []) {
    if (entry.script_name === undefined || entry.script_name === workerName) {
      workflows.set(entry.name, entry);
    }
  }
  for (const [className, entry] of Object.entries(config.exports ?? {})) {
    if (entry.type === 'workflow') {
      workflows.set(entry.name, { ...entry, class_name: className });
    }
  }
  return [...workflows.values()];
}

async function publishWorkflow(
  api: CloudflareApi,
  accountId: string,
  workerName: string,
  workflow: WorkflowDeclaration,
): Promise<void> {
  const { name, limits, concurrency, schedules, default_retention, jurisdiction } = workflow;
  const crons = Array.isArray(schedules) ? schedules : schedules ? [schedules] : [];
  try {
    await api.request('PUT', apiPath`/accounts/${accountId}/workflows/${name}`, {
      json: {
        script_name: workerName,
        class_name: workflow.class_name,
        ...(limits ? { limits } : {}),
        ...(concurrency ? { concurrency } : {}),
        ...(schedules ? { schedules: crons.map((cron) => ({ cron })) } : {}),
        ...(default_retention ? { default_retention } : {}),
        ...(jurisdiction ? { jurisdiction } : {}),
      },
    });
  } catch (error) {
    if (error instanceof CloudflareApiError && error.codes.includes(10_208) && schedules) {
      throw new Error(
        `Workflow "${name}" has "schedules" configured, but scheduled Workflows require a paid Workers plan.`,
        { cause: error },
      );
    }
    if (error instanceof CloudflareApiError && error.codes.includes(10_209) && jurisdiction) {
      throw new Error(
        `Workflow "${name}" already exists with a different jurisdiction, and a Workflow's jurisdiction cannot be changed after it is created. Give the Workflow a new name, or delete the existing Workflow first, which also deletes its instances.`,
        { cause: error },
      );
    }
    throw error;
  }
}

/** Repeat `read` while Cloudflare has not caught up with the deployment yet. */
async function waitForDeployedWorker<T>(
  read: () => Promise<T | undefined>,
  isPending: (error: unknown) => boolean,
): Promise<T> {
  using wait = deadline(EMAIL_ROUTING_WAIT_MS, {
    reason: () =>
      new Error('Email Routing could not find the deployed Worker yet. Re-run the deployment.'),
  });
  for (;;) {
    try {
      const value = await read();
      if (value !== undefined) {
        return value;
      }
    } catch (error) {
      if (!isPending(error)) {
        throw error;
      }
    }
    // Rejects with the reason above once the wait runs out.
    await sleep(EMAIL_ROUTING_POLL_MS, wait);
  }
}

type EmailRoutingChange = {
  type: 'added' | 'updated' | 'deleted' | 'conflict';
  target: string;
  remote?: { id?: string };
};

function isCatchAll(address: string): boolean {
  return address.startsWith('*@') && address.length > 2;
}

function emailRoutingRule(address: string, workerName: string) {
  const actions = [{ type: 'worker', value: [workerName] }];
  return isCatchAll(address)
    ? { matchers: [{ type: 'all' }], actions }
    : { matchers: [{ type: 'literal', field: 'to', value: address }], actions };
}

async function applyEmailRoutingChange(
  api: CloudflareApi,
  zoneId: string,
  change: EmailRoutingChange,
  workerName: string,
  tag: string,
): Promise<void> {
  const owned = {
    ...emailRoutingRule(change.target, workerName),
    enabled: true,
    source: 'wrangler',
    owner_worker_tag: tag,
  };
  if (isCatchAll(change.target)) {
    await api.request('PUT', apiPath`/zones/${zoneId}/email/routing/rules/catch_all`, {
      json:
        change.type === 'deleted'
          ? {
              matchers: [{ type: 'all' }],
              actions: [{ type: 'drop' }],
              enabled: false,
              name: '',
              source: 'api',
            }
          : owned,
    });
    return;
  }
  if (change.type === 'added') {
    await api.request('POST', apiPath`/zones/${zoneId}/email/routing/rules`, { json: owned });
    return;
  }
  const ruleId = change.remote?.id;
  if (!ruleId) {
    throw new Error(
      `Email Routing plan was missing the rule id for "${change.target}"; re-run the deployment.`,
    );
  }
  if (change.type === 'deleted') {
    await api.request('DELETE', apiPath`/zones/${zoneId}/email/routing/rules/${ruleId}`);
  } else {
    await api.request('PUT', apiPath`/zones/${zoneId}/email/routing/rules/${ruleId}`, {
      json: owned,
    });
  }
}

/**
 * The refusal for an Email Routing plan that deletes or takes over rules. A standalone cf asks
 * in a terminal, but Void ran `cf workers triggers deploy` without one, so cf always refused
 * here. Deploys keep refusing, and name each change and how to resolve it.
 */
function destructiveEmailRoutingError(changes: ReadonlyArray<EmailRoutingChange>): Error {
  const lines = changes.map((change) =>
    change.type === 'deleted'
      ? `  - ${change.target}: this Worker's rule would be deleted, because the address is no longer in \`cloudflare.addresses\``
      : `  - ${change.target}: another rule already routes this address, and would be taken over`,
  );
  return new Error(
    [
      'The Worker is deployed, but Email Routing was not changed. Its plan deletes or takes over rules, which a deploy does not do without confirmation:',
      ...lines,
      'Delete those rules in the Cloudflare dashboard (Email > Email Routing > Routing rules), or keep their addresses in `cloudflare.addresses`, then deploy again.',
    ].join('\n'),
  );
}

/** Plan this Worker's Email Routing rules on Cloudflare, then apply the plan. */
async function publishEmailRouting(
  api: CloudflareApi,
  accountId: string,
  workerName: string,
  addresses: ReadonlyArray<string>,
): Promise<void> {
  const tag = await waitForDeployedWorker(
    async () => {
      const service = await api.request<{
        default_environment?: { script?: { tag?: string } };
      }>('GET', apiPath`/accounts/${accountId}/workers/services/${workerName}`);
      return service.default_environment?.script?.tag || undefined;
    },
    (error) =>
      error instanceof CloudflareApiError &&
      (error.codes.includes(10_007) || error.codes.includes(10_090)),
  );
  const rules: Array<ReturnType<typeof emailRoutingRule>> = [];
  const catchAllRules: Array<{ target: string; rule: ReturnType<typeof emailRoutingRule> }> = [];
  for (const address of addresses) {
    const rule = emailRoutingRule(address, workerName);
    if (isCatchAll(address)) {
      catchAllRules.push({ target: address, rule });
    } else {
      rules.push(rule);
    }
  }
  const plan = await waitForDeployedWorker(
    () =>
      api.request<{ zones?: Array<{ zone_id: string; changes: Array<EmailRoutingChange> }> }>(
        'POST',
        apiPath`/accounts/${accountId}/email/routing/rules/plan`,
        { json: { owner_worker_tag: tag, rules, catch_all_rules: catchAllRules } },
      ),
    (error) => error instanceof CloudflareApiError && error.codes.includes(2016),
  );
  const zones = plan.zones ?? [];
  const destructive = zones.flatMap((zone) =>
    zone.changes.filter((change) => change.type === 'deleted' || change.type === 'conflict'),
  );
  if (destructive.length > 0) {
    throw destructiveEmailRoutingError(destructive);
  }
  const failed: Array<string> = [];
  for (const zone of zones) {
    for (const change of zone.changes) {
      try {
        await applyEmailRoutingChange(api, zone.zone_id, change, workerName, tag);
      } catch (error) {
        failed.push(`${change.target}: ${failureMessage(error)}`);
      }
    }
  }
  if (failed.length > 0) {
    throw new Error(
      [
        `The Worker is deployed, but Email Routing was not fully applied (${failed.length} change(s) failed). Re-run the deployment to retry.`,
        ...failed.map((failure) => `Email Routing change failed: ${failure}`),
      ].join('\n'),
    );
  }
}

function partialFailure(workerName: string, failures: ReadonlyArray<TriggerFailure>): Error {
  const categories = new Map<string, Array<TriggerFailure>>();
  for (const failure of failures) {
    categories.set(failure.category, [...(categories.get(failure.category) ?? []), failure]);
  }
  const details = [...categories]
    .map(
      ([category, entries]) =>
        `  ${category}:\n${entries
          .map(
            (entry) =>
              `    - ${entry.resource ? `${entry.resource}: ` : ''}${failureMessage(entry.error)}`,
          )
          .join('\n')}`,
    )
    .join('\n\n');
  return new Error(
    `Trigger configuration for "${workerName}" was only partially updated:\n\n${details}\n\nSuccessful trigger changes were not rolled back.`,
  );
}

/** Apply the triggers and Worker settings in a Wrangler-format config to a deployed Worker. */
export async function deployCloudflareWorkerTriggers(
  api: CloudflareApi,
  accountId: string,
  workerName: string,
  config: WranglerTriggerConfig,
): Promise<void> {
  // Read before any change, so an unreadable snapshot changes nothing.
  const settings = cloudflareWorkerSettingsFromSnapshot({
    observability: config.observability,
    logpush: config.logpush,
    tail_consumers: config.tail_consumers,
  });
  const scriptPath = apiPath`/accounts/${accountId}/workers/scripts/${workerName}`;
  const routes = configuredRoutes(config);
  const subdomain = await publishSubdomain(api, accountId, workerName, scriptPath, config, routes);
  const zoneRoutes = (routes ?? []).filter((route) => !isCustomDomain(route));
  const domains = (routes ?? []).filter(isCustomDomain);
  if (!subdomain.wanted && subdomain.inSync && zoneRoutes.length > 0) {
    await assertRoutesUnassigned(api, accountId, workerName, zoneRoutes);
  }
  const workflows = ownedWorkflows(config, workerName);
  if (
    !subdomain.wanted &&
    workflows.length > 0 &&
    subdomain.current.url === undefined &&
    !(await accountHasSubdomain(api, accountId).catch((error: unknown) => {
      // As cf did, a token that may not read the subdomain does not stop the Workflows.
      if (error instanceof CloudflareApiError && error.codes.includes(NOT_AUTHORIZED)) {
        return true;
      }
      throw error;
    }))
  ) {
    throw new Error(
      `Workflows require your account to have a workers.dev subdomain. Register a workers.dev subdomain here:\n${onboardingUrl(accountId)}`,
    );
  }

  const failures: Array<TriggerFailure> = [];
  const changes: Array<Promise<void>> = [];
  if (zoneRoutes.length > 0) {
    changes.push(
      settle(failures, 'Routes', () =>
        publishRoutes(api, accountId, workerName, scriptPath, zoneRoutes),
      ),
    );
  }
  if (domains.length > 0) {
    changes.push(
      settle(failures, 'Custom domains', () => publishCustomDomains(api, scriptPath, domains)),
    );
  }
  const crons = config.triggers?.crons;
  if (crons !== undefined) {
    changes.push(
      settle(failures, 'Cron schedules', async () => {
        await api.request('PUT', `${scriptPath}/schedules`, {
          json: crons.map((cron) => ({ cron })),
        });
      }),
    );
  }
  for (const consumer of config.queues?.consumers ?? []) {
    changes.push(
      settle(failures, 'Queue consumers', () =>
        publishQueueConsumer(api, accountId, workerName, consumer),
      ),
    );
  }
  for (const workflow of workflows) {
    changes.push(
      settle(
        failures,
        'Workflows',
        () => publishWorkflow(api, accountId, workerName, workflow),
        `Workflow "${workflow.name}"`,
      ),
    );
  }
  await Promise.all(changes);

  if (config.addresses !== undefined) {
    try {
      await publishEmailRouting(api, accountId, workerName, config.addresses);
    } catch (error) {
      if (failures.length === 0) {
        throw error;
      }
      failures.push({ category: 'Email routing', error });
    }
  }
  if (failures.length > 0) {
    throw partialFailure(workerName, failures);
  }
  if (settings) {
    await api.request('PATCH', `${scriptPath}/script-settings`, { json: settings });
  }
}
