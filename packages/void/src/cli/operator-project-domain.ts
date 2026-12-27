import { randomBytes } from 'node:crypto';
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
type ProjectDomainProgress = { setup: { step: 'access' | 'dns' | 'done' } };
type ProjectDomainRemoval = {
  removedFrom: { slug: string } | null;
  forwards: string | null;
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
  if (plan.forwards) {
    rows.push(['Forwards', text(plan.forwards)]);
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

/** Whether the domain and a random name answer over HTTPS from here. Any answer counts. */
async function answersOverHttps(hostname: string): Promise<boolean> {
  const name = `x${randomBytes(6).toString('hex')}`;
  try {
    await Promise.all(
      [hostname, `${name}.${hostname}`].map(async (host) => {
        const response = await fetch(`https://${host}/`, {
          redirect: 'manual',
          signal: AbortSignal.timeout(30_000),
        });
        await response.body?.cancel();
      }),
    );
    return true;
  } catch {
    return false;
  }
}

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
    if (preview.names) {
      log.info(
        `The old names forward to ${preview.hostname} at once. Check in Cloudflare that its certificate is active first.`,
      );
    }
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
  // The platform saves how far it is, so a rerun starts over and finds what is there.
  for (const [name, label] of Object.entries(steps)) {
    const { setup } = await request<ProjectDomainProgress>(
      client,
      args,
      `/project-domains/${encodeURIComponent(hostname)}/continue`,
    );
    if (setup.step === name) {
      throw new OperatorClientError(`${label} did not finish. Run the same command again.`);
    }
    if (!args.json) {
      step(label);
    }
  }
  const https = await answersOverHttps(hostname);
  if (args.json) {
    console.log(JSON.stringify({ ...preview, dryRun: false, https }, null, 2));
    return;
  }
  if (!https) {
    log.message(
      'Cloudflare is still issuing the certificate.\nThis takes up to 24 hours for a new domain.\nThen rerun the same command.',
      { symbol: pc.yellow('◌') },
    );
    return;
  }
  step(`HTTPS answers at ${hostname}`);
  log.message(
    [
      preview.names
        ? 'The names are open.'
        : 'Names open with the next deploy that has routing.subdomains.',
      ...(preview.forwards
        ? ['The old names forward to them until you delete their certificate.']
        : []),
    ].join(' '),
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
          ? `${hostname} and every name below it stop answering for ${text(preview.removedFrom.slug)}.`
          : `No project has ${hostname}. This deletes what Void left in Cloudflare.`,
        ...(preview.removedFrom && preview.forwards
          ? [`${text(preview.forwards)} stops forwarding.`]
          : []),
      ].join('\n'),
      'Project domain removal',
    );
  }
  if (args.plan) {
    return;
  }
  if (!(await confirmed(args, `Take ${hostname} away?`))) {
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
      step('Access: domain and names removed');
    }
  }
  if (removal.deleted) {
    step(`${removal.deleted.routes} routes and ${removal.deleted.records} DNS records deleted`);
  }
  for (const entry of removal.unfinished) {
    log.warn(`${text(entry)}\nThe platform tries this again by itself.`);
  }
  if (removal.forwards) {
    log.message(
      'The zone stays in your account. The old names\nanswer 404 until a deploy asks for them.',
    );
    log.warn(`Delete the certificate for\n${text(removal.forwards)}\nif you won't use them again.`);
  }
  printSuccess(`${hostname} is no longer used.`);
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
