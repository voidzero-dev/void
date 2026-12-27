import { randomBytes } from 'node:crypto';
import { PROJECT_DOMAIN_CHECK_PATH } from '@void/platform';
import type { ProjectDomainAnswer } from '@void/platform';
import { confirm, isCancel } from './interactive-prompts.ts';
import type { OperatorArgs } from './operator-args.ts';
import { OperatorClientError } from './operator-client.ts';
import type { OperatorClient } from './operator-client.ts';
import { log, note, pc, printSuccess, sanitizeTerminalText } from './output.ts';

type ProjectDomainPlan = {
  project: { slug: string; protected: boolean };
  hostname: string;
  forwards: string | null;
  names: boolean;
  creates: Array<{ kind: string; name: string }>;
};
type ProjectDomainProgress = {
  setup: { step: 'access' | 'dns' | 'https' | 'done'; oldNames: 'answer' | 'closed' | 'forward' };
};
type ProjectDomainRemoval = {
  removedFrom: { slug: string } | null;
  forwards: string | null;
  oldNamesStay: boolean;
  deleted: { routes: number; records: number } | null;
  unfinished: Array<string>;
};

const text = sanitizeTerminalText;

/** A refusal with what stands in the way, one line each. */
function explained(error: unknown): Error {
  if (!(error instanceof OperatorClientError)) {
    return error as Error;
  }
  if (error.status === 404 && error.code === 'not_found') {
    return new OperatorClientError(
      "This Void platform can't give a project a domain of its own. Upgrade it with `void platform upgrade`. Nothing changed.",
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
    ['Answers', pc.bold(plan.hostname)],
    ['', pc.bold(`*.${plan.hostname}`)],
  ];
  if (plan.forwards && plan.names) {
    rows.push(['Forwards', `${text(plan.forwards)} → the same name on ${plan.hostname}`]);
  }
  rows.push(['Access', `${plan.project.protected ? 'sign-in' : 'public'}, like the project`]);
  for (const { kind, name } of plan.creates) {
    rows.push(['create', `${kind.padEnd(10)}  ${text(name)}`]);
  }
  return rows
    .map(([label, value]) => {
      const padded = label.padEnd(8);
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

/** What the domain said over HTTPS: the platform's own answer, or something else. */
type HttpsAnswer = { answer: ProjectDomainAnswer } | { reached: true };

/**
 * Ask the domain and a random name over HTTPS from here, and return null when either doesn't answer.
 * The platform decides whether the answer is its own.
 */
async function askOverHttps(hostname: string): Promise<HttpsAnswer | null> {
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
      responses.map(async (response): Promise<ProjectDomainAnswer> => response.json()),
    );
    if (domain.installationId === subdomain.installationId) {
      return { answer: subdomain };
    }
  } catch {
    // A sign-in, or another server.
  }
  return { reached: true };
}

/** The last step. Returns why it has to wait, or null when it is done. */
async function finishOverHttps(
  client: OperatorClient,
  args: OperatorArgs,
  hostname: string,
): Promise<string | null> {
  const answer = await askOverHttps(hostname);
  if (!answer) {
    return 'Cloudflare is still issuing the certificate. This takes up to 24 hours for a new domain.';
  }
  try {
    await request(
      client,
      args,
      `/project-domains/${encodeURIComponent(hostname)}/continue`,
      answer,
    );
    return null;
  } catch (error) {
    if (error instanceof OperatorClientError && error.code === 'answered_elsewhere') {
      return text(error.message);
    }
    throw error;
  }
}

const SETTING_MISSING =
  "Subdomains need routing.subdomains in the app's config. They open with the next deploy that has it.";

async function addProjectDomain(client: OperatorClient, args: OperatorArgs): Promise<void> {
  const hostname = String(args.body.domain).toLowerCase();
  if (typeof args.body.project !== 'string') {
    throw new OperatorClientError(
      'Name the project: void platform domain add <domain> --project <name>.',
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
      preview.names
        ? "Old addresses start forwarding when the new domain's certificate is ready."
        : SETTING_MISSING,
    );
  }
  if (args.plan) {
    return;
  }
  if (!(await confirmed(args, `Give this domain to ${text(preview.project.slug)}?`))) {
    log.info('Nothing changed.');
    return;
  }
  await request(client, args, path, { hostname });
  const steps = { access: 'Access and routing', dns: 'DNS and routes' } as const;
  let progress: ProjectDomainProgress | undefined;
  // The platform saves how far it is, so a rerun starts over and finds what is there.
  for (const [name, label] of Object.entries(steps)) {
    progress = await request<ProjectDomainProgress>(
      client,
      args,
      `/project-domains/${encodeURIComponent(hostname)}/continue`,
    );
    if (progress.setup.step === name) {
      throw new OperatorClientError(`${label} did not finish. Run the same command again.`);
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
        ...(progress?.setup.oldNames === 'answer'
          ? ['Old addresses keep working until the certificate is ready.']
          : []),
        'Run the same command again to finish.',
      ].join('\n'),
      { symbol: pc.yellow('◌') },
    );
    return;
  }
  step(`HTTPS answers at ${hostname}`);
  log.message(preview.names ? 'Subdomains are open, and old addresses forward.' : SETTING_MISSING);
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
          ? `${hostname} and every subdomain stop answering for ${text(preview.removedFrom.slug)}.`
          : `No project has ${hostname}. This deletes what Void left in Cloudflare.`,
        ...(preview.removedFrom && preview.forwards
          ? [
              preview.oldNamesStay
                ? `${text(preview.forwards)} goes on answering as before.`
                : `${text(preview.forwards)} answers 404 until a deploy with routing.subdomains.`,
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
    step(`${text(removal.removedFrom.slug)} stopped answering`);
    if (!removal.unfinished.some((entry) => entry.startsWith('Access:'))) {
      step('Access: domain and subdomains removed');
    }
  }
  if (removal.deleted) {
    step(`${removal.deleted.routes} routes and ${removal.deleted.records} DNS records deleted`);
  }
  for (const entry of removal.unfinished) {
    log.warn(`${text(entry)}\nThe platform tries this again by itself.`);
  }
  if (removal.forwards && !removal.oldNamesStay) {
    log.warn(
      `Delete the certificate for\n${text(removal.forwards)}\nif you won't use those addresses again.`,
    );
  }
  printSuccess(`${hostname} was removed. It stays in your Cloudflare account.`);
}

/** `void platform domain add` and `remove`: the running platform does the work. */
export async function runProjectDomainOperatorCommand(
  client: OperatorClient,
  args: OperatorArgs,
): Promise<void> {
  await (args.action === 'add'
    ? addProjectDomain(client, args)
    : removeProjectDomain(client, args));
}
