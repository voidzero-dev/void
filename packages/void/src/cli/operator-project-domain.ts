import { checkProjectDomainOverHttps } from '@void/platform';
import { confirm, isCancel } from './interactive-prompts.ts';
import type { OperatorArgs } from './operator-args.ts';
import { OperatorClientError } from './operator-client.ts';
import type { OperatorClient } from './operator-client.ts';
import { log, note, pc, printSuccess, sanitizeTerminalText } from './output.ts';

/** What the administrator confirms. The platform compares it with the current state. */
type ProjectDomainState = {
  assignment: string | null;
  protected: boolean;
  subdomains: boolean;
  oldSubdomainsServed: boolean;
};
type ProjectDomainPlan = {
  project: { slug: string };
  hostname: string;
  oldSubdomains: string | null;
  creates: Array<{ kind: string; name: string }>;
  active: boolean;
  state: ProjectDomainState;
};
/** What the platform returns once the project has the domain. */
type AssignedProjectDomain = ProjectDomainPlan & { setup: ProjectDomainSetup };
/** The platform increases `revision` each time the setup starts again. */
type ProjectDomainSetup = { revision: number; step: 'access' | 'dns' | 'https' | 'done' };
type ProjectDomainStatus = {
  setup: ProjectDomainSetup;
  oldSubdomains: string | null;
  state: ProjectDomainState;
};
type ProjectDomainRemovalPlan = {
  target: { hostname: string };
  removedFrom: { slug: string };
  oldSubdomains: string | null;
  state: ProjectDomainState;
};
type ProjectDomainRemoval = {
  removedFrom: { slug: string };
  oldSubdomains: string | null;
  oldSubdomainsServed: boolean;
  deleted: { routes: number; records: number } | null;
  unfinished: Array<string>;
};

const text = sanitizeTerminalText;

const SETUP_RESTARTED = 'setup_restarted';
/** The setup that this command runs is over. */
const SETUP_ENDED = new Set(['preview_changed', 'domain_not_found', SETUP_RESTARTED]);

/**
 * The domain can belong to another project by the time the command runs again. `--yes` would then
 * change that project without a question.
 */
const CHECK_PLAN =
  'Run this command with `--plan`, and check which project has the domain and what would change.';
const CHECK_THEN_FINISH = `${CHECK_PLAN} If that's still right, run it again to finish the setup.`;

/**
 * The error as text, with one conflicting record or route per line. The message names everything in
 * the details, so they are only kept for `--json`.
 */
function requestError(error: unknown, json: boolean): Error {
  if (!(error instanceof OperatorClientError)) {
    return error as Error;
  }
  // Hono answers an unknown path with text, so a platform without this API doesn't return JSON.
  if (error.status === 404 && (error.code === 'not_found' || error.code === 'invalid_response')) {
    return new OperatorClientError(
      "This Void platform doesn't support separate domains for projects. Upgrade it with `void platform upgrade`. Nothing changed.",
      'platform_outdated',
      error.status,
    );
  }
  if (error.code === 'preview_changed') {
    return new OperatorClientError(`${error.message} ${CHECK_PLAN}`, error.code, error.status);
  }
  if (error.code === 'project_domain_step_failed') {
    return new OperatorClientError(
      `${error.message} ${CHECK_THEN_FINISH}`,
      error.code,
      error.status,
    );
  }
  if (json) {
    return error;
  }
  const { conflicts = [] } = (error.details ?? {}) as {
    conflicts?: Array<{ type: string; name: string; target: string }>;
  };
  const width = (field: 'type' | 'name') =>
    Math.max(...conflicts.map((conflict) => conflict[field].length));
  const lines = conflicts.map(({ type, name, target }) =>
    `  ${type.padEnd(width('type'))}  ${name.padEnd(width('name'))}  ${target}`.trimEnd(),
  );
  return new OperatorClientError(
    [error.message, ...lines].map(text).join('\n'),
    error.code,
    error.status,
  );
}

/** `unknownOutcome` is what to do if the platform doesn't say whether it made the change. */
async function request<T>(
  client: OperatorClient,
  args: OperatorArgs,
  path: string,
  body: Record<string, unknown>,
  unknownOutcome = `The change may have been made. ${CHECK_THEN_FINISH}`,
): Promise<T> {
  try {
    return (await client.request(path, {
      method: 'POST',
      body,
      timeoutMs: args.timeoutMs,
      unknownOutcome,
    })) as T;
  } catch (error) {
    if (error instanceof OperatorClientError && error.code === 'internal_error') {
      throw new OperatorClientError(`${error.message} ${unknownOutcome}`, error.code, error.status);
    }
    throw requestError(error, args.json);
  }
}

/** Ask the platform what a change would do. */
const requestPlan = <T>(
  client: OperatorClient,
  args: OperatorArgs,
  path: string,
  body: Record<string, unknown> = {},
) => request<T>(client, args, path, { ...body, dryRun: true }, 'Nothing changed.');

/** The old subdomains that are redirected while the domain is active, or null if there are none. */
const redirectedSubdomains = ({
  oldSubdomains,
  state,
}: Pick<ProjectDomainPlan, 'oldSubdomains' | 'state'>) => (state.subdomains ? oldSubdomains : null);

function planLines(plan: ProjectDomainPlan): string {
  const access = plan.state.protected ? 'protected' : 'public';
  const rows: Array<[label: string, value: string]> = [
    ['Project', `${pc.bold(text(plan.project.slug))} (${access})`],
    ['Hostnames', pc.bold(plan.hostname)],
  ];
  if (plan.state.subdomains) {
    rows.push(['', pc.bold(`*.${plan.hostname}`)]);
  }
  const redirected = redirectedSubdomains(plan);
  if (redirected) {
    rows.push(['Redirects', `${text(redirected)} → *.${plan.hostname}`]);
  }
  rows.push([
    'Access',
    `${plan.state.protected ? 'Sign-in required' : 'Public'} (same as the project)`,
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

/**
 * Show what the command would do and ask for a confirmation. Returns false if it should end here.
 * Only a plan that was asked for with `--plan` is a result. Otherwise this uses stderr, so that
 * the question is visible when stdout goes to a file.
 */
async function confirmChange(
  args: OperatorArgs,
  change: Readonly<{ title: string; plan: string; notes: Array<string>; question: string }>,
): Promise<boolean> {
  const output = args.plan ? process.stdout : process.stderr;
  // A script with `--json --yes` reads stderr only for an error.
  if (!args.json || !args.yes) {
    note(change.plan, change.title, { output });
    change.notes.forEach((line) => log.info(line, { output }));
  }
  if (args.plan || args.yes) {
    return !args.plan;
  }
  const answer = await confirm({ message: change.question, initialValue: false, output });
  if (!isCancel(answer) && answer) {
    return true;
  }
  if (args.json) {
    throw new OperatorClientError('Cancelled. Nothing changed.', 'cancelled');
  }
  log.info('Nothing changed.', { output });
  return false;
}

const step = (message: string) => log.message(message, { symbol: pc.green('✔') });

const CERTIFICATE_MISSING =
  'Cloudflare is still issuing the certificate. This can take up to 24 hours for a new domain.';

/**
 * Run the HTTPS check. `waiting` is the reason if it hasn't passed yet. If the domain doesn't respond,
 * this only reads the current status, because someone else can have completed the setup. If the
 * platform fails to return it, nothing has changed, and the last status still applies.
 */
async function finishOverHttps(
  hostname: string,
  status: ProjectDomainStatus,
  continueSetup: (body?: Record<string, unknown>) => Promise<ProjectDomainStatus>,
): Promise<{ status: ProjectDomainStatus; waiting: string | null }> {
  const responses = await checkProjectDomainOverHttps(hostname);
  try {
    const checked = await continueSetup(responses ? { responses } : {});
    return {
      status: checked,
      waiting: checked.setup.step === 'done' ? null : CERTIFICATE_MISSING,
    };
  } catch (error) {
    if (error instanceof OperatorClientError && error.code === 'https_check_failed') {
      return { status, waiting: text(error.message) };
    }
    if (!responses && error instanceof OperatorClientError && !SETUP_ENDED.has(error.code)) {
      return { status, waiting: CERTIFICATE_MISSING };
    }
    throw error;
  }
}

/** What to deploy before the old subdomains are redirected, or null if none will be. */
function appPreparation(
  plan: Pick<ProjectDomainPlan, 'hostname' | 'oldSubdomains' | 'active' | 'state'>,
): string | null {
  const redirected = redirectedSubdomains(plan);
  return redirected && !plan.active
    ? `If the app reads the subdomain from the hostname, first deploy a version that accepts both \`${redirected.slice(1)}\` and \`.${plan.hostname}\`.`
    : null;
}

const SUBDOMAINS_DISABLED =
  'Subdomains are disabled. To enable them, set routing.subdomains in void.config.ts and deploy the project.';

async function addProjectDomain(client: OperatorClient, args: OperatorArgs): Promise<void> {
  if (typeof args.body.project !== 'string') {
    throw new OperatorClientError(
      'Specify the project: void platform domain add <domain> --project <name>.',
      'invalid_argument',
    );
  }
  const path = `/projects/${encodeURIComponent(args.body.project)}/domain`;
  const preview = await requestPlan<ProjectDomainPlan>(client, args, path, {
    hostname: args.body.domain,
  });
  // The platform normalizes the domain, so every later request uses its spelling.
  const { hostname } = preview;
  const preparation = appPreparation(preview);
  if (args.json && args.plan) {
    console.log(JSON.stringify({ ...preview, preparation }, null, 2));
    return;
  }
  const confirmed = await confirmChange(args, {
    title: 'Project domain plan',
    plan: planLines(preview),
    notes: [
      ...(preview.state.assignment
        ? [
            `${text(preview.project.slug)} already has this domain.${preview.active ? '' : ' The command continues its setup.'}`,
          ]
        : []),
      ...(preview.state.subdomains ? [] : [SUBDOMAINS_DISABLED]),
      ...(redirectedSubdomains(preview)
        ? [
            preview.active
              ? 'The old subdomains are redirected.'
              : 'The old subdomains are redirected once the new domain works over HTTPS.',
          ]
        : []),
      ...(preparation ? [text(preparation)] : []),
    ],
    question: `Assign this domain to ${text(preview.project.slug)}?`,
  });
  if (!confirmed) {
    return;
  }
  const assigned = await request<AssignedProjectDomain>(client, args, path, {
    hostname,
    expected: preview.state,
  });
  const { revision } = assigned.setup;
  const continueSetup = async (body: Record<string, unknown> = {}) => {
    const { domain } = await request<{ domain: ProjectDomainStatus }>(
      client,
      args,
      `/project-domains/${encodeURIComponent(hostname)}/continue`,
      { assignment: assigned.state.assignment, revision, ...body },
    );
    // Another administrator can start the setup again at any time. Then this request changed nothing.
    if (domain.setup.revision !== revision) {
      throw new OperatorClientError(
        `The setup started again while this command ran. ${CHECK_THEN_FINISH}`,
        SETUP_RESTARTED,
      );
    }
    return domain;
  };
  const runStep = async (label: string) => {
    const next = await continueSetup();
    if (!args.json) {
      step(label);
    }
    return next;
  };
  // Running the command again repeats all steps. They skip what already exists.
  await runStep('Cloudflare Access and routing');
  const prepared = await runStep('DNS records and Workers routes');
  const needsCheck = prepared.setup.step === 'https';
  const { status, waiting } = needsCheck
    ? await finishOverHttps(hostname, prepared, continueSetup)
    : { status: prepared, waiting: null };
  const active = status.setup.step === 'done';
  if (args.json) {
    // What applies now. A deployment can have changed it since the plan.
    const { oldSubdomains, state } = status;
    const result = { ...assigned, oldSubdomains, state, active };
    console.log(
      JSON.stringify(
        {
          ...result,
          preparation: appPreparation(result),
          dryRun: false,
          waiting,
        },
        null,
        2,
      ),
    );
    return;
  }
  if (waiting) {
    log.message(
      [
        waiting,
        ...(status.state.oldSubdomainsServed
          ? ['The old subdomains keep working until then.']
          : []),
        CHECK_THEN_FINISH,
      ].join('\n'),
      { symbol: pc.yellow('◌') },
    );
    return;
  }
  step(needsCheck ? `HTTPS check for ${hostname}` : `${hostname} is already active`);
  log.message(
    !status.state.subdomains
      ? SUBDOMAINS_DISABLED
      : redirectedSubdomains(status)
        ? 'Subdomains are enabled. The old subdomains are redirected.'
        : 'Subdomains are enabled.',
  );
}

async function removeProjectDomain(client: OperatorClient, args: OperatorArgs): Promise<void> {
  const preview = await requestPlan<ProjectDomainRemovalPlan>(client, args, args.path);
  const { hostname } = preview.target;
  if (args.json && args.plan) {
    console.log(JSON.stringify(preview, null, 2));
    return;
  }
  const confirmed = await confirmChange(args, {
    title: 'Project domain removal',
    plan: [
      `${text(preview.removedFrom.slug)} will no longer be served on ${hostname} and *.${hostname}.`,
      ...(preview.oldSubdomains
        ? [
            preview.state.oldSubdomainsServed
              ? `${text(preview.oldSubdomains)} keeps working.`
              : `${text(preview.oldSubdomains)} returns 404 until the next deploy or rollback with routing.subdomains.`,
          ]
        : []),
    ].join('\n'),
    notes: [],
    question: `Remove ${hostname}?`,
  });
  if (!confirmed) {
    return;
  }
  const removal = await request<ProjectDomainRemoval>(
    client,
    args,
    `/project-domains/${encodeURIComponent(hostname)}/remove`,
    { expected: preview.state },
    `The domain may already be removed. ${CHECK_PLAN} If no project has it, it was removed.`,
  );
  if (args.json) {
    console.log(JSON.stringify(removal, null, 2));
    return;
  }
  step(`${text(removal.removedFrom.slug)} is no longer served on ${hostname}`);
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
