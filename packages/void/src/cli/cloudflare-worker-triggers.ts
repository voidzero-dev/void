/**
 * Apply a Worker's triggers from a Wrangler-format config, as `cf workers triggers deploy` did:
 * the workers.dev subdomain, routes, Custom Domains, Cron Triggers, Queue consumers, Workflows
 * and Email Routing rules, then the Worker-wide settings a version upload leaves untouched.
 *
 * A field the config omits is left as it is: no `routes` keeps the routes and Custom Domains, no
 * `triggers.crons` keeps the schedules, and no `addresses` keeps the Email Routing rules.
 */
import { cloudflareWorkerSettingsFromSnapshot } from '@void/deploy-cloudflare';
import { CloudflareApiError, apiPath } from '@void/deploy-cloudflare/api';
import type { CloudflareApi } from '@void/deploy-cloudflare/api';
import { isRecord } from '@void/deploy-core';

type Json = Record<string, unknown>;

/** cf's request date for the subdomain API, which takes `previews_enabled`. */
const SUBDOMAIN_API_DATE = '2025-08-01';
/** How long Email Routing waits for a just-deployed Worker to appear, and between polls. */
const EMAIL_ROUTING_WAIT_MS = 30_000;
const EMAIL_ROUTING_POLL_MS = 3000;

/** A route as Wrangler writes it: a pattern, or a pattern with its zone or Custom Domain flag. */
type WorkerRoute = string | Json;

/** One trigger kind that failed while the others went on, as cf reported partial updates. */
type TriggerFailure = { category: string; resource?: string; error: unknown };

function isCustomDomain(route: WorkerRoute): route is Json {
  return typeof route !== 'string' && route.custom_domain === true;
}

/** The routes the config manages, or undefined when it leaves them as they are. */
function configuredRoutes(config: Json): Array<WorkerRoute> | undefined {
  if (config.routes === undefined && config.route === undefined) {
    return undefined;
  }
  const routes: Array<WorkerRoute> = [];
  for (const route of Array.isArray(config.routes) ? config.routes : [config.route]) {
    if (typeof route === 'string' || isRecord(route)) {
      routes.push(route);
    }
  }
  return routes;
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

/** `workers_dev` when set, otherwise on exactly when there are no routes, as cf decides it. */
async function publishSubdomain(
  api: CloudflareApi,
  scriptPath: string,
  config: Json,
  routes: ReadonlyArray<WorkerRoute> | undefined,
): Promise<void> {
  let enabled: boolean;
  if (typeof config.workers_dev === 'boolean') {
    enabled = config.workers_dev;
  } else if (routes) {
    enabled = routes.length === 0;
  } else if (typeof config.preview_urls === 'boolean') {
    // Only Preview URLs are managed: keep the workers.dev route the Worker has.
    const current = await api.request<Json>('GET', `${scriptPath}/subdomain`);
    enabled = current.enabled === true;
  } else {
    return;
  }
  await api.request('POST', `${scriptPath}/subdomain`, {
    json: {
      enabled,
      ...(typeof config.preview_urls === 'boolean'
        ? { previews_enabled: config.preview_urls }
        : {}),
    },
    headers: { 'Cloudflare-Workers-Script-Api-Date': SUBDOMAIN_API_DATE },
  });
}

async function publishCustomDomains(
  api: CloudflareApi,
  scriptPath: string,
  domains: ReadonlyArray<Json>,
): Promise<void> {
  // cf takes over an existing origin or DNS record when it cannot ask, as here.
  await api.request('PUT', `${scriptPath}/domains/records`, {
    json: {
      override_scope: true,
      override_existing_origin: true,
      override_existing_dns_record: true,
      origins: domains.map((domain) => ({
        hostname: domain.pattern,
        zone_id: domain.zone_id,
        zone_name: domain.zone_name,
        enabled: domain.enabled,
        previews_enabled: domain.previews_enabled,
      })),
    },
  });
}

async function publishQueueConsumer(
  api: CloudflareApi,
  accountId: string,
  workerName: string,
  consumer: Json,
): Promise<void> {
  const queueName = String(consumer.queue);
  const [queue] = await api.request<Array<Json>>('GET', apiPath`/accounts/${accountId}/queues`, {
    query: { page: 1, name: queueName },
  });
  if (!queue || typeof queue.queue_id !== 'string') {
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
      max_wait_time_ms: typeof timeout === 'number' ? timeout * 1000 : undefined,
      max_concurrency: consumer.max_concurrency,
      retry_delay: consumer.retry_delay,
    },
  };
  const existing: Array<Json> = [];
  for (const entry of Array.isArray(queue.consumers) ? queue.consumers : []) {
    if (
      isRecord(entry) &&
      entry.type === 'worker' &&
      (entry.script ?? entry.script_name ?? entry.service) === workerName
    ) {
      existing.push(entry);
    }
  }
  if (existing.length > 1) {
    throw new Error(`Queue "${queueName}" has more than one consumer for Worker ${workerName}.`);
  }
  const consumerId = existing[0]?.consumer_id;
  if (typeof consumerId === 'string') {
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
function ownedWorkflows(config: Json, workerName: string): Array<Json> {
  const workflows = new Map<string, Json>();
  for (const entry of Array.isArray(config.workflows) ? config.workflows : []) {
    if (
      isRecord(entry) &&
      typeof entry.name === 'string' &&
      (entry.script_name === undefined || entry.script_name === workerName)
    ) {
      workflows.set(entry.name, entry);
    }
  }
  for (const [className, entry] of Object.entries(isRecord(config.exports) ? config.exports : {})) {
    if (isRecord(entry) && entry.type === 'workflow' && typeof entry.name === 'string') {
      workflows.set(entry.name, { ...entry, class_name: className });
    }
  }
  return [...workflows.values()];
}

async function publishWorkflow(
  api: CloudflareApi,
  accountId: string,
  workerName: string,
  workflow: Json,
): Promise<void> {
  const name = String(workflow.name);
  const { limits, concurrency, schedules, default_retention, jurisdiction } = workflow;
  const crons: Array<unknown> = Array.isArray(schedules) ? schedules : schedules ? [schedules] : [];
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
  const deadline = Date.now() + EMAIL_ROUTING_WAIT_MS;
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
    if (Date.now() + EMAIL_ROUTING_POLL_MS >= deadline) {
      throw new Error(
        'Email Routing could not find the deployed Worker yet. Re-run the deployment.',
      );
    }
    await new Promise((resolve) => {
      setTimeout(resolve, EMAIL_ROUTING_POLL_MS);
    });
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

function emailRoutingRule(address: string, workerName: string): Json {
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

/** Plan this Worker's Email Routing rules on Cloudflare, then apply the plan. */
async function publishEmailRouting(
  api: CloudflareApi,
  accountId: string,
  workerName: string,
  addresses: ReadonlyArray<string>,
): Promise<void> {
  const tag = await waitForDeployedWorker(
    async () => {
      const service = await api.request<Json>(
        'GET',
        apiPath`/accounts/${accountId}/workers/services/${workerName}`,
      );
      const script = isRecord(service.default_environment)
        ? service.default_environment.script
        : undefined;
      const scriptTag = isRecord(script) ? script.tag : undefined;
      return typeof scriptTag === 'string' && scriptTag ? scriptTag : undefined;
    },
    (error) =>
      error instanceof CloudflareApiError &&
      (error.codes.includes(10_007) || error.codes.includes(10_090)),
  );
  const rules: Array<Json> = [];
  const catchAllRules: Array<Json> = [];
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
  if (
    zones.some((zone) =>
      zone.changes.some((change) => change.type === 'deleted' || change.type === 'conflict'),
    )
  ) {
    throw new Error(
      'The Worker is deployed, but Email Routing has destructive changes (deletes or takeover conflicts) that need confirmation. Re-run the deployment interactively, or remove the conflicting entries from `addresses`.',
    );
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
  config: Json,
): Promise<void> {
  // Read before any change, so an unreadable snapshot changes nothing.
  const settings = cloudflareWorkerSettingsFromSnapshot(config);
  const scriptPath = apiPath`/accounts/${accountId}/workers/scripts/${workerName}`;
  const routes = configuredRoutes(config);
  await publishSubdomain(api, scriptPath, config, routes);

  const failures: Array<TriggerFailure> = [];
  const changes: Array<Promise<void>> = [];
  const zoneRoutes = (routes ?? []).filter((route) => !isCustomDomain(route));
  const domains = (routes ?? []).filter(isCustomDomain);
  if (zoneRoutes.length > 0) {
    changes.push(
      settle(failures, 'Routes', async () => {
        await api.request('PUT', `${scriptPath}/routes`, {
          json: zoneRoutes.map((route) => (typeof route === 'string' ? { pattern: route } : route)),
        });
      }),
    );
  }
  if (domains.length > 0) {
    changes.push(
      settle(failures, 'Custom domains', () => publishCustomDomains(api, scriptPath, domains)),
    );
  }
  const triggers = isRecord(config.triggers) ? config.triggers : {};
  if (Array.isArray(triggers.crons)) {
    const crons: Array<unknown> = triggers.crons;
    changes.push(
      settle(failures, 'Cron schedules', async () => {
        await api.request('PUT', `${scriptPath}/schedules`, {
          json: crons.map((cron) => ({ cron })),
        });
      }),
    );
  }
  const queues = isRecord(config.queues) ? config.queues : {};
  for (const consumer of Array.isArray(queues.consumers) ? queues.consumers : []) {
    if (isRecord(consumer)) {
      changes.push(
        settle(failures, 'Queue consumers', () =>
          publishQueueConsumer(api, accountId, workerName, consumer),
        ),
      );
    }
  }
  for (const workflow of ownedWorkflows(config, workerName)) {
    changes.push(
      settle(
        failures,
        'Workflows',
        () => publishWorkflow(api, accountId, workerName, workflow),
        `Workflow "${String(workflow.name)}"`,
      ),
    );
  }
  await Promise.all(changes);

  if (Array.isArray(config.addresses)) {
    const addresses: Array<string> = [];
    for (const address of config.addresses) {
      if (typeof address === 'string') {
        addresses.push(address);
      }
    }
    try {
      await publishEmailRouting(api, accountId, workerName, addresses);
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
