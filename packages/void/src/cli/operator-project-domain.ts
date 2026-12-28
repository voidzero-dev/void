import { randomBytes } from 'node:crypto';
import { PROJECT_DOMAIN_CHECK_PATH } from '@void/platform';
import type { ProjectDomainCheckResponse } from '@void/platform';
import { confirm, isCancel } from './interactive-prompts.ts';
import type { OperatorArgs } from './operator-args.ts';
import { OperatorClientError } from './operator-client.ts';
import type { OperatorClient } from './operator-client.ts';
import { log, note, pc, printSuccess, sanitizeTerminalText } from './output.ts';

type ProjectDomainPlan = {
  project: { slug: string; protected: boolean };
  hostname: string;
  oldSubdomains: string | null;
  subdomains: boolean;
  creates: Array<{ kind: string; name: string }>;
};
type ProjectDomainProgress = {
  setup: { step: 'access' | 'dns' | 'https' | 'done'; oldSubdomainsServed: boolean };
};
type ProjectDomainRemoval = {
  removedFrom: { slug: string } | null;
  oldSubdomains: string | null;
  oldSubdomainsServed: boolean;
  deleted: { routes: number; records: number } | null;
  unfinished: Array<string>;
};

const text = sanitizeTerminalText;

/** Adds the conflicting records and routes to the error message, one per line. */
function explained(error: unknown): Error {
  if (!(error instanceof OperatorClientError)) {
    return error as Error;
  }
  if (error.status === 404 && error.code === 'not_found') {
    return new OperatorClientError(
      "This Void platform doesn't support separate domains for projects. Upgrade it with `void platform upgrade`. Nothing changed.",
      'platform_outdated',
      error.status,
    );
  }
  const { conflicts } = (error.details ?? {}) as {
    conflicts?: Array<{ type: string; name: string; target: string }>;
  };
  if (!conflicts) {
    return error;
  }
  const width = (field: 'type' | 'name') =>
    Math.max(...conflicts.map((conflict) => conflict[field].length));
  const lines = conflicts.map(({ type, name, target }) =>
    `  ${type.padEnd(width('type'))}  ${name.padEnd(width('name'))}  ${target}`.trimEnd(),
  );
  return new OperatorClientError(
    text(error.message) + `\n${lines.map(text).join('\n')}`,
    error.code,
    error.status,
    error.details,
  );
}

async function request<T>(
  client: OperatorClient,
  args: OperatorArgs,
  path: string,
  body: Record<string, unknown> = {},
): Promise<T> {
  try {
    return (await client.request(path, {
      method: 'POST',
      body,
      timeoutMs: args.timeoutMs,
      unknownOutcome: 'Run the same command again to finish it.',
    })) as T;
  } catch (error) {
    throw explained(error);
  }
}

function planLines(plan: ProjectDomainPlan): string {
  const access = plan.project.protected ? 'protected' : 'public';
  const rows: Array<[label: string, value: string]> = [
    ['Project', `${pc.bold(text(plan.project.slug))} (${access})`],
    ['Hostnames', pc.bold(plan.hostname)],
    ['', pc.bold(`*.${plan.hostname}`)],
  ];
  if (plan.oldSubdomains && plan.subdomains) {
    rows.push(['Redirects', `${text(plan.oldSubdomains)} → *.${plan.hostname}`]);
  }
  rows.push([
    'Access',
    `${plan.project.protected ? 'Sign-in required' : 'Public'} (same as the project)`,
  ]);
  for (const { kind, name } of plan.creates) {
    rows.push([
      'create',
      `${(kind === 'route' ? 'Workers route' : 'DNS record').padEnd(13)}  ${text(name)}`,
    ]);
  }
  return rows
    .map(([label, value]) => {
      const padded = label.padEnd(9);
      return `${label === 'create' ? pc.green(padded) : pc.dim(padded)}  ${value}`;
    })
    .join('\n');
}

async function confirmed(args: OperatorArgs, message: string): Promise<boolean> {
  if (args.yes) {
    return true;
  }
  const answer = await confirm({ message, initialValue: false });
  return !isCancel(answer) && answer;
}

const step = (message: string) => log.message(message, { symbol: pc.green('✔') });

/** The result of the HTTPS check: the platform's response, or `unreadable` for any other response. */
type HttpsCheckResult = { response: ProjectDomainCheckResponse } | { unreadable: true };

/**
 * Request the domain and a random subdomain over HTTPS. Returns null if one of the requests fails,
 * for example because there is no certificate yet. The platform then checks that the response came
 * from itself.
 */
async function requestOverHttps(hostname: string): Promise<HttpsCheckResult | null> {
  const name = `x${randomBytes(6).toString('hex')}`;
  let responses: Array<Response>;
  try {
    responses = await Promise.all(
      [hostname, `${name}.${hostname}`].map((host) =>
        fetch(`https://${host}${PROJECT_DOMAIN_CHECK_PATH}`, {
          redirect: 'manual',
          signal: AbortSignal.timeout(30_000),
        }),
      ),
    );
  } catch {
    return null;
  }
  try {
    const [domain, subdomain] = await Promise.all(
      responses.map(async (response): Promise<ProjectDomainCheckResponse> => response.json()),
    );
    if (domain.installationId === subdomain.installationId) {
      return { response: subdomain };
    }
  } catch {
    // A sign-in page or another server.
  }
  return { unreadable: true };
}

/** Run the HTTPS check. Returns the reason if it hasn't passed yet, or null. */
async function finishOverHttps(
  client: OperatorClient,
  args: OperatorArgs,
  hostname: string,
): Promise<string | null> {
  const result = await requestOverHttps(hostname);
  if (!result) {
    return 'Cloudflare is still issuing the certificate. This can take up to 24 hours for a new domain.';
  }
  try {
    await request(
      client,
      args,
      `/project-domains/${encodeURIComponent(hostname)}/continue`,
      result,
    );
    return null;
  } catch (error) {
    if (error instanceof OperatorClientError && error.code === 'https_check_failed') {
      return text(error.message);
    }
    throw error;
  }
}

const SUBDOMAINS_DISABLED =
  'Subdomains are disabled. To enable them, set routing.subdomains in void.config.ts and deploy the project.';

async function addProjectDomain(client: OperatorClient, args: OperatorArgs): Promise<void> {
  const hostname = String(args.body.domain).toLowerCase();
  if (typeof args.body.project !== 'string') {
    throw new OperatorClientError(
      'Specify the project: void platform domain add <domain> --project <name>.',
      'invalid_argument',
    );
  }
  const path = `/projects/${encodeURIComponent(args.body.project)}/domain`;
  const preview = await request<{ changes?: ProjectDomainPlan } & ProjectDomainPlan>(
    client,
    args,
    path,
    { hostname, dryRun: true },
  );
  if (args.json && args.plan) {
    console.log(JSON.stringify(preview, null, 2));
    return;
  }
  if (!args.json) {
    note(planLines(preview), 'Project domain plan');
    log.info(
      preview.subdomains
        ? 'The old subdomains are redirected once the new domain works over HTTPS.'
        : SUBDOMAINS_DISABLED,
    );
  }
  if (args.plan) {
    return;
  }
  if (!(await confirmed(args, `Assign this domain to ${text(preview.project.slug)}?`))) {
    log.info('Nothing changed.');
    return;
  }
  await request(client, args, path, { hostname });
  const steps = {
    access: 'Cloudflare Access and routing',
    dns: 'DNS records and Workers routes',
  } as const;
  let progress: ProjectDomainProgress | undefined;
  // Running the command again repeats all steps. They skip what already exists.
  for (const [name, label] of Object.entries(steps)) {
    progress = await request<ProjectDomainProgress>(
      client,
      args,
      `/project-domains/${encodeURIComponent(hostname)}/continue`,
    );
    if (progress.setup.step === name) {
      throw new OperatorClientError(
        `This step didn't complete: ${label}. Run the same command again.`,
      );
    }
    if (!args.json) {
      step(label);
    }
  }
  const waiting =
    progress?.setup.step === 'https' ? await finishOverHttps(client, args, hostname) : null;
  if (args.json) {
    console.log(JSON.stringify({ ...preview, dryRun: false, active: !waiting, waiting }, null, 2));
    return;
  }
  if (waiting) {
    log.message(
      [
        waiting,
        ...(progress?.setup.oldSubdomainsServed
          ? ['The old subdomains keep working until then.']
          : []),
        'Run the same command again to finish.',
      ].join('\n'),
      { symbol: pc.yellow('◌') },
    );
    return;
  }
  step(`HTTPS check for ${hostname}`);
  log.message(
    preview.subdomains
      ? 'Subdomains are enabled. The old subdomains are redirected.'
      : SUBDOMAINS_DISABLED,
  );
}

async function removeProjectDomain(client: OperatorClient, args: OperatorArgs): Promise<void> {
  const hostname = decodeURIComponent(args.path.split('/')[2]).toLowerCase();
  const preview = await request<ProjectDomainRemoval>(client, args, args.path, { dryRun: true });
  if (args.json && args.plan) {
    console.log(JSON.stringify(preview, null, 2));
    return;
  }
  if (!args.json) {
    note(
      [
        preview.removedFrom
          ? `${text(preview.removedFrom.slug)} is no longer served on ${hostname} and *.${hostname}.`
          : `${hostname} isn't assigned to a project. This deletes the DNS records and Workers routes that Void created for it.`,
        ...(preview.removedFrom && preview.oldSubdomains
          ? [
              preview.oldSubdomainsServed
                ? `${text(preview.oldSubdomains)} keeps working.`
                : `${text(preview.oldSubdomains)} returns 404 until the next deploy or rollback with routing.subdomains.`,
            ]
          : []),
      ].join('\n'),
      'Project domain removal',
    );
  }
  if (args.plan) {
    return;
  }
  if (!(await confirmed(args, `Remove ${hostname}?`))) {
    log.info('Nothing changed.');
    return;
  }
  const removal = await request<ProjectDomainRemoval>(client, args, args.path);
  if (args.json) {
    console.log(JSON.stringify(removal, null, 2));
    return;
  }
  if (removal.removedFrom) {
    step(`${text(removal.removedFrom.slug)} is no longer served on ${hostname}`);
    if (!removal.unfinished.some((entry) => entry.startsWith('Access:'))) {
      step('Domain removed from Cloudflare Access');
    }
  }
  if (removal.deleted) {
    step(
      `${removal.deleted.routes} Workers routes and ${removal.deleted.records} DNS records deleted`,
    );
  }
  for (const entry of removal.unfinished) {
    log.warn(`${text(entry)}\nThe platform tries this again automatically.`);
  }
  if (removal.oldSubdomains && !removal.oldSubdomainsServed) {
    log.warn(
      `If you no longer need the subdomains ${text(removal.oldSubdomains)}, delete their certificate in Cloudflare.`,
    );
  }
  printSuccess(`${hostname} was removed. The domain is still in your Cloudflare account.`);
}

/** `void platform domain add` and `remove`. They call the platform's operator API. */
export async function runProjectDomainOperatorCommand(
  client: OperatorClient,
  args: OperatorArgs,
): Promise<void> {
  await (args.action === 'add'
    ? addProjectDomain(client, args)
    : removeProjectDomain(client, args));
}
