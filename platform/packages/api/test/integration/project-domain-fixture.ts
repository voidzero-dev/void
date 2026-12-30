import type { ProjectDomainCheckResponses } from '@void/platform';
import { eq, sql } from 'drizzle-orm';
import { vi } from 'vite-plus/test';
import { deleteDomain } from '../../src/db.ts';
import type { Db } from '../../src/db.ts';
import type { ApiEnv } from '../../src/env.ts';
import app, { scheduled } from '../../src/index.ts';
import { readProjectAuditLog } from '../../src/project-audit.ts';
import {
  addProjectDomain,
  continueProjectDomain,
  planProjectDomainRemoval,
  removeProjectDomain,
} from '../../src/project-domain.ts';
import type { ProjectDomainSetupRun } from '../../src/project-domain.ts';
import { reconcileProjectCleanupJobs } from '../../src/provisioning/cleanup.ts';
import type { ProjectDomainRoute } from '../../src/routing-records.ts';
import { domains, projectCleanupJobs } from '../../src/schema.ts';
import { markProjectCustomDomainsChanged } from '../../src/zero-trust/state.ts';
import { createMockExecutionContext, createOperatorToken, createTestUser } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { cloudflareZone, OWN } from './project-domain-zone.ts';
import { createSubdomainPlatform } from './project-subdomains-fixture.ts';

export const FROM_PLATFORM = { installationId: 'installation-test', hostname: OWN };

/** The whole hourly run, as Cloudflare starts it. */
export const runHourly = (bindings: ApiEnv['Bindings']) =>
  scheduled(
    { scheduledTime: Date.now(), cron: '0 * * * *' } as ScheduledController,
    bindings,
    createMockExecutionContext(),
  );

/**
 * What 1.21.1 does when a user deletes the domain in the project's settings. It doesn't know that the
 * domain has DNS records, Workers routes and a redirect. This is its state when the last step, the
 * update of Access, failed: its hourly repair has that left.
 */
export async function removeOnOlderPlatform(env: TestEnv, hostname: string): Promise<void> {
  await env.db.transaction(async (tx) => {
    const [domain] = await tx.select().from(domains).where(eq(domains.hostname, hostname));
    if (domain) {
      await env.ROUTING.delete(`domain:${hostname}`);
      await markProjectCustomDomainsChanged(tx, domain.project_id);
      await deleteDomain(tx, domain.id);
    }
  });
}

/**
 * Lets work that runs at the same time go as far as it can: to its end, or until it waits for the
 * work that is running now.
 */
export async function endOrWait(work: Promise<unknown>, most = 1000): Promise<void> {
  await Promise.race([
    work,
    new Promise((resolve) => {
      setTimeout(resolve, most);
    }),
  ]);
}

const openTransactions = new Set<Db>();

/** A few milliseconds, for `latency`. */
export const randomWait = () =>
  new Promise((resolve) => {
    setTimeout(resolve, Math.random() * 8);
  });

/** Deletions of a DNS record or route that didn't hold the lock of its domain. */
export const unlockedDeletions: Array<string> = [];

/**
 * `deleteProjectDomainTraffic` holds this lock and checks under it that no project has the domain.
 * So a deletion without the lock is one that calls Cloudflare another way.
 */
function watchDeletions(db: Db) {
  const open = openTransactions;
  // oxlint-disable-next-line typescript/unbound-method -- This only asks whether it is watched already.
  if (!vi.isMockFunction(db.transaction)) {
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementation((work, config) =>
      transaction(async (tx) => {
        open.add(tx);
        try {
          return await work(tx);
        } finally {
          open.delete(tx);
        }
      }, config),
    );
  }
  return async (hostname: string, path: string) => {
    // PGlite answers nothing outside of its one transaction. On PostgreSQL, another transaction can
    // wait for this lock, so it can't answer.
    const [transaction] = open;
    const reader = process.env.VOID_TEST_DATABASE_URL ? db : transaction;
    const held = await reader?.execute(
      sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(${`void:project-domain:${hostname}`}, 0)`,
    );
    if (!held?.rows.length) {
      unlockedDeletions.push(path);
    }
  };
}

/** A platform with one project, `previews`, and one domain that an administrator can assign to it. */
export async function createProjectDomainPlatform(
  env: TestEnv,
  options: Partial<Parameters<typeof createSubdomainPlatform>[1]> & {
    /** More domains that are zones of the account. */
    otherHostnames?: ReadonlyArray<string>;
    /** Waits before each response of Cloudflare, so requests at the same time overlap. */
    latency?: () => Promise<unknown>;
  } = {},
) {
  const zone = cloudflareZone();
  const zones = new Map([[OWN, zone]]);
  for (const [index, hostname] of (options.otherHostnames ?? []).entries()) {
    zones.set(hostname, cloudflareZone(hostname, String(index).padStart(32, '0')));
  }
  const watchDeletion = watchDeletions(env.db);
  let { certificate } = options;
  const fixture = await createSubdomainPlatform(env, {
    ...options,
    certificate: () => certificate?.(),
    async cloudflare(url, init) {
      await options.latency?.();
      const [hostname, zone] =
        [...zones].find(([name, { id }]) =>
          url.pathname.endsWith('/zones')
            ? url.searchParams.get('name') === name
            : url.pathname.includes(`/zones/${id}/`) || url.searchParams.get('zone_id') === id,
        ) ?? [...zones][0];
      const { interrupt, interruptAt } = zone;
      const deletes = interruptAt === 'delete';
      if (
        interrupt &&
        (deletes ? url.pathname.endsWith('/workers/routes') : init?.method === 'POST')
      ) {
        zone.interrupt = undefined;
        await interrupt();
      }
      // Last of the three reads of the DNS step.
      if (zone.hold && url.pathname.endsWith('/workers/domains')) {
        const { hold } = zone;
        zone.hold = undefined;
        await hold();
      }
      if (init?.method === 'DELETE' && zone.has(url)) {
        await watchDeletion(hostname, url.pathname);
      }
      return zone.answer(url, init);
    },
  });
  const { bindings } = fixture;
  const row = async () => (await env.db.select().from(domains).where(eq(domains.hostname, OWN)))[0];
  const plan = (project = 'previews') =>
    addProjectDomain(bindings, env.db, {
      project,
      hostname: OWN,
      expected: null,
      actorUserId: null,
    });
  const add = async (project = 'previews') =>
    addProjectDomain(bindings, env.db, {
      project,
      hostname: OWN,
      expected: (await plan(project)).state,
      actorUserId: null,
    });
  const next = async (responses?: ProjectDomainCheckResponses) => {
    const { id: assignment, zone_setup } = await row();
    const run = { assignment, revision: Number(zone_setup?.revision) };
    return (await continueProjectDomain(bindings, env.db, OWN, run, responses)).setup;
  };
  /** All steps except the last one, which needs a response from the domain. */
  const settle = async () => {
    while (!['https', 'done'].includes((await next()).step)) {
      // Each call does one step.
    }
  };
  const confirm = () => next({ domain: FROM_PLATFORM, subdomain: FROM_PLATFORM });
  return {
    ...fixture,
    zone,
    zones,
    /** What Cloudflare returns for the certificates of the platform domain from now on. */
    answerCertificates(response: () => Response) {
      certificate = response;
    },
    plan,
    add,
    next,
    settle,
    confirm,
    async give() {
      await add();
      await settle();
      await confirm();
    },
    async remove() {
      const { state } = await planProjectDomainRemoval(bindings, env.db, OWN);
      return removeProjectDomain(bindings, env.db, OWN, state, null);
    },
    deleteProject: async () =>
      app.fetch(
        new Request(`http://localhost/projects/${fixture.project.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${fixture.user.jwt}` },
        }),
        bindings,
      ),
    hourly: () => runHourly(bindings),
    /** The cleanup jobs, as if the time until their next run was over. */
    async cleanUp() {
      await env.db.update(projectCleanupJobs).set({ next_attempt_at: new Date(0).toISOString() });
      await reconcileProjectCleanupJobs(env.db, bindings);
    },
    audit: async () =>
      (
        await readProjectAuditLog(env.db, fixture.project.id, { page: 1, limit: 20, offset: 0 })
      ).entries
        .filter(({ action }) => action.startsWith('domain_'))
        .map(({ action, details }) => ({ action, details })),
    async route(key = 'previews') {
      const raw = await env.ROUTING.get(key);
      return raw
        ? (JSON.parse(raw) as {
            version: string;
            subdomains?: boolean;
            projectDomain?: ProjectDomainRoute;
            zeroTrust?: { audiences: Array<{ hostname: string; audience: string }> };
          })
        : null;
    },
    row,
  };
}

/** The operator API, as an administrator with the CLI uses it. */
export async function operatorApi(
  env: TestEnv,
  fixture: Pick<Awaited<ReturnType<typeof createProjectDomainPlatform>>, 'bindings'>,
) {
  const administrator = await createTestUser(env.db, 'admin', 'github', undefined, 'free', 'admin');
  const token = await createOperatorToken(env.db, administrator);
  return async (path: string, body: object) => {
    const response = await app.fetch(
      new Request(`http://localhost/operator/v1/${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      fixture.bindings,
    );
    return { status: response.status, body: await response.json<Record<string, unknown>>() };
  };
}

type OperatorResponse = Readonly<{ status: number; body: Record<string, unknown> }>;

/** The requests of the operator API for project domains, as the CLI sends them. */
export async function operatorDomains(env: TestEnv, fixture: Parameters<typeof operatorApi>[1]) {
  const request = await operatorApi(env, fixture);
  const planAssignment = (project: string, hostname = OWN) =>
    request(`projects/${project}/domain`, { hostname, dryRun: true });
  const confirmAssignment = (
    run: ProjectDomainSetupRun,
    responses: ProjectDomainCheckResponses,
    hostname = OWN,
  ) => request(`project-domains/${hostname}/continue`, { ...run, responses });
  const succeeded = ({ status, body }: OperatorResponse) => {
    if (status !== 200) {
      throw new Error(`${status}: ${JSON.stringify(body)}`);
    }
    return body;
  };
  return {
    planAssignment,
    confirmAssignment,
    continueSetup: (run: ProjectDomainSetupRun, responses?: ProjectDomainCheckResponses) =>
      request(`project-domains/${OWN}/continue`, { ...run, responses }),
    /** Every step, the last one with `confirms`. */
    async assign(
      project: string,
      { hostname = OWN, confirms = true }: { hostname?: string; confirms?: boolean } = {},
    ): Promise<ProjectDomainSetupRun> {
      const { state: expected } = succeeded(await planAssignment(project, hostname));
      const { state, setup } = succeeded(
        await request(`projects/${project}/domain`, { hostname, expected }),
      );
      const run = {
        assignment: (state as { assignment: string }).assignment,
        revision: (setup as { revision: number }).revision,
      };
      for (const _step of ['access', 'dns']) {
        succeeded(await request(`project-domains/${hostname}/continue`, run));
      }
      if (confirms) {
        const response = { ...FROM_PLATFORM, hostname };
        succeeded(
          await confirmAssignment(run, { domain: response, subdomain: response }, hostname),
        );
      }
      return run;
    },
    async remove(hostname = OWN): Promise<void> {
      const { state: expected } = succeeded(
        await request(`project-domains/${hostname}/remove`, { dryRun: true }),
      );
      succeeded(await request(`project-domains/${hostname}/remove`, { expected }));
    },
  };
}
