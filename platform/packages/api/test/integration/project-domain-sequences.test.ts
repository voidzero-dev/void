import { and, eq, isNotNull } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vite-plus/test';
import { computeAssetHash } from '../../src/assets.ts';
import { getDeployment, getProjectBySlug } from '../../src/db.ts';
import app from '../../src/index.ts';
import type { ProjectDomainSetupRun } from '../../src/project-domain.ts';
import type { ProjectDomainRoute } from '../../src/routing-records.ts';
import { domains, projectCleanupJobs } from '../../src/schema.ts';
import type { DeployManifest } from '../../src/types.ts';
import {
  reconcileProjectZeroTrust,
  setProjectZeroTrustProtection,
} from '../../src/zero-trust/project.ts';
import { getProjectZeroTrustState } from '../../src/zero-trust/state.ts';
import {
  clearTables,
  createTestProject,
  readAllEvents,
  setupEnv,
  stageUploadedAsset,
  teardownEnv,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import {
  createProjectDomainPlatform,
  endOrWait,
  FROM_PLATFORM,
  operatorDomains,
  randomWait,
  removeOnOlderPlatform,
  runHourly,
  unlockedDeletions,
} from './project-domain-fixture.ts';

/**
 * Random sequences of everything that changes a project's domain, compared with a small model of what
 * the docs promise: which project has a domain, what exists at Cloudflare and what the routes say.
 * An operation can stop halfway and run again, or run at the same time as another one.
 */
const PROJECTS = ['previews', 'docs'] as const;
const HOSTNAMES = ['example-previews.dev', 'example-docs.dev'] as const;
type Slug = (typeof PROJECTS)[number];
type Hostname = (typeof HOSTNAMES)[number];

type Operation =
  | { do: 'assign'; project: Slug; hostname: Hostname }
  /** With the setup that a client saw before the last one, and what it got then, when `late`. */
  | { do: 'confirm'; hostname: Hostname; late: boolean }
  | { do: 'remove'; hostname: Hostname }
  | { do: 'remove on an older version'; hostname: Hostname }
  | { do: 'replace zone'; hostname: Hostname }
  | { do: 'delete project'; project: Slug }
  | { do: 'deploy'; project: Slug; subdomains: boolean }
  | { do: 'protect'; project: Slug; protected: boolean }
  | { do: 'scheduled run' };

type Step = Readonly<{
  operation: Operation;
  /** Run at the same time, one after the other: from the start, or while `operation` waits. */
  also?: ReadonlyArray<Operation>;
  alsoStarts?: 'together' | 'at the first change' | 'before a deletion reads';
  /** Fails this write at Cloudflare or of a route once, and runs the operation again. */
  fails?: Readonly<{ where: 'zone' | 'access or route'; at: number; applied: boolean }>;
}>;

type ModelProject = Readonly<{
  live: Readonly<{ subdomains: boolean; onPlatformDomain: boolean }> | null;
  protected: boolean;
}>;
type ModelDomain = Readonly<{
  project: Slug;
  active: boolean;
  /** Cloudflare has another zone since the domain was assigned. */
  zoneReplaced: boolean;
}>;
type Model = Readonly<{
  projects: Readonly<Record<Slug, ModelProject>>;
  domains: Readonly<Record<Hostname, ModelDomain | null>>;
}>;

const withProject = (model: Model, slug: Slug, project: ModelProject): Model => ({
  ...model,
  projects: { ...model.projects, [slug]: project },
});
const withDomain = (model: Model, hostname: Hostname, domain: ModelDomain | null): Model => ({
  ...model,
  domains: { ...model.domains, [hostname]: domain },
});
const domainOf = (model: Model, slug: Slug) =>
  HOSTNAMES.find((hostname) => model.domains[hostname]?.project === slug);

/** What the docs promise after one operation. `isCurrent`: a confirmation is for this setup. */
function expected(model: Model, operation: Operation, isCurrent: boolean): Model {
  switch (operation.do) {
    case 'assign': {
      const { project, hostname } = operation;
      const domain = model.domains[hostname];
      if (
        (domainOf(model, project) ?? hostname) !== hostname ||
        (domain?.project ?? project) !== project
      ) {
        return model;
      }
      const active = domain !== null && domain.active && !domain.zoneReplaced;
      return withDomain(model, hostname, { project, active, zoneReplaced: false });
    }
    case 'confirm': {
      const domain = model.domains[operation.hostname];
      if (!domain || !isCurrent || domain.zoneReplaced) {
        return model;
      }
      const project = model.projects[domain.project];
      return withDomain(
        withProject(model, domain.project, {
          ...project,
          live: project.live && { ...project.live, onPlatformDomain: false },
        }),
        operation.hostname,
        { ...domain, active: true },
      );
    }
    case 'remove':
    case 'remove on an older version':
      return withDomain(model, operation.hostname, null);
    case 'replace zone': {
      const domain = model.domains[operation.hostname];
      return withDomain(model, operation.hostname, domain && { ...domain, zoneReplaced: true });
    }
    case 'delete project': {
      const hostname = domainOf(model, operation.project);
      const next = withProject(model, operation.project, { live: null, protected: false });
      return hostname ? withDomain(next, hostname, null) : next;
    }
    case 'deploy': {
      const { project: slug, subdomains } = operation;
      const project = model.projects[slug];
      // The platform has no certificate for the old subdomains, except the one that is in use.
      const served = project.live?.subdomains === true && project.live.onPlatformDomain;
      return subdomains && !served && !domainOf(model, slug)
        ? model
        : withProject(model, slug, {
            ...project,
            live: { subdomains, onPlatformDomain: subdomains && served },
          });
    }
    case 'protect':
      return withProject(model, operation.project, {
        ...model.projects[operation.project],
        protected: operation.protected,
      });
    case 'scheduled run':
      return model;
  }
}

/** The same random numbers for the same seed (mulberry32). */
function randomNumbers(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d_2b_79_f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  const below = (limit: number) => Math.floor(next() * limit);
  return {
    below,
    chance: (probability: number) => next() < probability,
    one: <T>(values: ReadonlyArray<T>): T => values[below(values.length)],
  };
}

function randomSteps(seed: number, count: number): ReadonlyArray<Step> {
  const random = randomNumbers(seed);
  const operation = (): Operation => {
    const project = random.one(PROJECTS);
    const hostname = random.one(HOSTNAMES);
    return random.one<() => Operation>([
      () => ({ do: 'assign', project, hostname }),
      () => ({ do: 'assign', project, hostname }),
      () => ({ do: 'assign', project, hostname }),
      () => ({ do: 'confirm', hostname, late: random.chance(0.3) }),
      () => ({ do: 'confirm', hostname, late: false }),
      () => ({ do: 'remove', hostname }),
      () => ({ do: 'remove', hostname }),
      () => ({ do: 'remove on an older version', hostname }),
      () => ({ do: 'replace zone', hostname }),
      () => ({ do: 'delete project', project }),
      () => ({ do: 'deploy', project, subdomains: random.chance(0.7) }),
      () => ({ do: 'deploy', project, subdomains: random.chance(0.7) }),
      () => ({ do: 'protect', project, protected: random.chance(0.5) }),
      () => ({ do: 'scheduled run' }),
      () => ({ do: 'scheduled run' }),
    ])();
  };
  /** The assignment of a domain ends, and someone assigns the domain again. */
  const reassignment = (first: Operation): ReadonlyArray<Operation> => {
    const hostname = random.one(HOSTNAMES);
    return [
      random.one<Operation>([
        first,
        { do: 'remove', hostname },
        { do: 'remove on an older version', hostname },
        { do: 'replace zone', hostname },
      ]),
      { do: 'assign', project: random.one(PROJECTS), hostname },
      { do: 'confirm', hostname, late: random.chance(0.5) },
    ];
  };
  return Array.from({ length: count }, (): Step => {
    const first = operation();
    if (random.chance(0.3)) {
      return {
        operation: first,
        fails: {
          where: random.one(['zone', 'access or route']),
          at: random.below(4),
          applied: random.chance(0.5),
        },
      };
    }
    if (random.chance(0.45)) {
      return {
        operation: first,
        also: random.chance(0.6)
          ? reassignment(first)
          : [random.chance(0.4) ? first : operation(), operation()],
        alsoStarts: random.one(['together', 'at the first change', 'before a deletion reads']),
      };
    }
    return { operation: first };
  });
}

/** PGlite runs one transaction at a time. On PostgreSQL, operations at the same time overlap. */
const latency = process.env.VOID_TEST_DATABASE_URL ? randomWait : undefined;

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(async () => {
  await teardownEnv();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  expect(unlockedDeletions.splice(0)).toEqual([]);
});

/** The platform under test, with every operation through the entry point that people use. */
async function realPlatform() {
  // The waits between two writes of one Workers KV key. There is no Workers KV here.
  const { setTimeout: wait } = globalThis;
  vi.stubGlobal('setTimeout', (work: () => void, delay?: number) =>
    wait(work, delay === 1100 ? 0 : delay),
  );
  await clearTables(env.db);
  for (const key of [...PROJECTS, ...HOSTNAMES.map((hostname) => `domain:${hostname}`)]) {
    await env.ROUTING.delete(key);
  }
  const fixture = await createProjectDomainPlatform(env, {
    otherHostnames: ['example-docs.dev'],
    latency,
  });
  const operator = await operatorDomains(env, fixture);
  const bytes = new TextEncoder().encode('page');
  const stage = (projectId: string) =>
    stageUploadedAsset(env, projectId, computeAssetHash(bytes.buffer, '/index.html'), bytes);
  const createProject = async (slug: Slug) => {
    const project = await createTestProject(env.db, fixture.user.id, slug);
    await stage(project.id);
    await reconcileProjectZeroTrust(fixture.bindings, env.db, project.id);
  };
  await createProject('docs');
  /** The setups that an open page or a running command can still confirm, with their zone. */
  const seen = new Map<Hostname, Array<{ run: ProjectDomainSetupRun; zone: string }>>(
    HOSTNAMES.map((hostname) => [hostname, []]),
  );
  const project = async (slug: Slug) => (await getProjectBySlug(env.db, slug))!;
  const zoneOf = (hostname: Hostname) => fixture.zones.get(hostname)!;
  let nextZone = 0;

  const run = async (operation: Operation): Promise<void> => {
    switch (operation.do) {
      case 'assign': {
        const { hostname } = operation;
        const zone = zoneOf(hostname).id;
        const setup = await operator.assign(operation.project, { hostname, confirms: false });
        seen.get(hostname)!.push({ run: setup, zone });
        return;
      }
      case 'confirm': {
        const { hostname } = operation;
        const last = seen.get(hostname)!.at(operation.late ? -2 : -1);
        if (last) {
          const domain = (
            await env.db.select().from(domains).where(eq(domains.hostname, hostname))
          )[0];
          const { id, records, routes } = zoneOf(hostname);
          const route = await fixture.route(`domain:${hostname}`);
          // A client can only read a response that this platform sent without a sign-in. For an
          // assignment of an earlier zone, it got the response before the zone was replaced.
          const response =
            (last.zone !== id && last.zone !== seen.get(hostname)!.at(-1)!.zone) ||
            (domain && records.length === 2 && routes.length === 2 && route && !route.zeroTrust)
              ? { ...FROM_PLATFORM, hostname }
              : 'unreadable';
          await operator.confirmAssignment(
            last.run,
            { domain: response, subdomain: response },
            hostname,
          );
        }
        return;
      }
      case 'remove':
        await operator.remove(operation.hostname);
        return;
      case 'remove on an older version':
        await removeOnOlderPlatform(env, operation.hostname);
        return;
      case 'replace zone': {
        const zone = zoneOf(operation.hostname);
        nextZone += 1;
        zone.id = String(nextZone).padStart(32, 'f');
        zone.records.length = 0;
        zone.routes.length = 0;
        return;
      }
      case 'delete project':
        await app.fetch(
          new Request(`http://localhost/projects/${(await project(operation.project)).id}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${fixture.user.jwt}` },
          }),
          fixture.bindings,
        );
        return;
      case 'deploy': {
        const response = await fixture.send(
          '/deploy',
          fixture.deployBody(operation.subdomains),
          undefined,
          await project(operation.project),
        );
        if (response.status === 200) {
          await readAllEvents(response);
        }
        return;
      }
      case 'protect':
        await setProjectZeroTrustProtection(
          fixture.bindings,
          env.db,
          (await project(operation.project)).id,
          operation.protected,
        );
        return;
      case 'scheduled run':
        await env.db.update(projectCleanupJobs).set({ next_attempt_at: new Date(0).toISOString() });
        await runHourly(fixture.bindings);
    }
  };

  const runStep = async ({ operation, also, alsoStarts, fails }: Step): Promise<void> => {
    const runOthers = async () => {
      for (const other of also ?? []) {
        await run(other).catch(() => {});
      }
    };
    if (fails) {
      if (fails.where === 'zone') {
        for (const zone of fixture.zones.values()) {
          zone.fail = { at: zone.writes.length + fails.at, applied: fails.applied };
        }
        await run(operation).catch(() => {});
        for (const zone of fixture.zones.values()) {
          zone.fail = undefined;
        }
      } else {
        await fixture.breakAt(fails, () => run(operation));
      }
      await run(operation).catch(() => {});
    } else if (!also) {
      await run(operation).catch(() => {});
    } else if (alsoStarts === 'together') {
      await Promise.allSettled([run(operation), runOthers()]);
    } else {
      let others: Promise<void> | undefined;
      const interrupt = async () => {
        if (!others) {
          others = runOthers();
          await endOrWait(others, 150);
        }
      };
      for (const zone of fixture.zones.values()) {
        zone.interruptAt = alsoStarts === 'at the first change' ? 'create' : 'delete';
        zone.interrupt = interrupt;
      }
      await run(operation).catch(() => {});
      for (const zone of fixture.zones.values()) {
        zone.interrupt = undefined;
      }
      await (others ?? runOthers());
    }
    for (const slug of PROJECTS) {
      if (!(await getProjectBySlug(env.db, slug))) {
        await createProject(slug);
      }
    }
  };
  // Its certificate expires after this deployment, so only this one has its subdomains there.
  await fixture.deploy(true);
  fixture.answerCertificates(() => Response.json({ success: true, result: [] }));
  return { ...fixture, zoneOf, run, runStep, seen };
}

type RealPlatform = Awaited<ReturnType<typeof realPlatform>>;

/** Whether a confirmation of the setup that this client saw is for the current one. */
async function isCurrent(platform: RealPlatform, operation: Operation): Promise<boolean> {
  if (operation.do !== 'confirm') {
    return false;
  }
  const { hostname, late } = operation;
  const [domain] = await env.db.select().from(domains).where(eq(domains.hostname, hostname));
  const seen = platform.seen.get(hostname)!.at(late ? -2 : -1);
  return (
    domain !== undefined &&
    domain.id === seen?.run.assignment &&
    domain.zone_setup?.revision === seen.run.revision &&
    domain.cf_hostname_id === seen.zone
  );
}

/** What PostgreSQL says, in the terms of the model. */
async function observedModel(platform: RealPlatform): Promise<Model> {
  let model: Model = {
    projects: {
      previews: { live: null, protected: false },
      docs: { live: null, protected: false },
    },
    domains: { 'example-previews.dev': null, 'example-docs.dev': null },
  };
  for (const slug of PROJECTS) {
    const project = (await getProjectBySlug(env.db, slug))!;
    const live = project.active_deployment_id
      ? await getDeployment(env.db, project.active_deployment_id)
      : null;
    const route = await platform.route(slug);
    model = withProject(model, slug, {
      live: live && {
        subdomains: (JSON.parse(live.manifest!) as DeployManifest).subdomains === true,
        onPlatformDomain: route?.subdomains === true,
      },
      protected: (await getProjectZeroTrustState(env.db, project.id))?.desired_protected ?? false,
    });
    const [domain] = await env.db
      .select()
      .from(domains)
      .where(and(eq(domains.project_id, project.id), isNotNull(domains.zone_setup)));
    if (domain) {
      const hostname = domain.hostname as Hostname;
      model = withDomain(model, hostname, {
        project: slug,
        active: domain.zone_setup!.activatedAt !== null,
        zoneReplaced: domain.cf_hostname_id !== platform.zoneOf(hostname).id,
      });
    }
  }
  return model;
}

/** What has to be true at Cloudflare and in the routes, given what the model says. */
async function problems(
  platform: RealPlatform,
  model: Model,
  { settled }: { settled: boolean },
): Promise<ReadonlyArray<string>> {
  const found: Array<string> = [];
  const check = (what: string, actual: unknown, wanted: unknown) => {
    if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
      found.push(`${what}: ${JSON.stringify(actual)} instead of ${JSON.stringify(wanted)}`);
    }
  };
  for (const hostname of HOSTNAMES) {
    const domain = model.domains[hostname];
    const zone = platform.zoneOf(hostname);
    const traffic = [
      ...zone.records.map(({ name }) => name),
      ...zone.routes.map(({ pattern }) => pattern),
    ].sort();
    const complete = [hostname, `*.${hostname}`, `${hostname}/*`, `*.${hostname}/*`].sort();
    const [row] = await env.db.select().from(domains).where(eq(domains.hostname, hostname));
    if (domain && !domain.zoneReplaced) {
      // A domain whose setup says that it has them can never lose them.
      if (settled || ['https', 'done'].includes(row?.zone_setup?.step ?? '')) {
        check(`traffic of ${hostname}`, traffic, complete);
      }
    } else if (settled) {
      check(`traffic of ${hostname}`, traffic, []);
    }
    if (settled) {
      const asks = domain !== null && model.projects[domain.project].protected;
      check(`sign-in on ${hostname}`, platform.atAccess(hostname) === 'sign-in', asks);
    }
  }
  if (!settled) {
    return found;
  }
  for (const slug of PROJECTS) {
    const { live, protected: isProtected } = model.projects[slug];
    const hostname = domainOf(model, slug);
    const active = hostname ? model.domains[hostname]!.active : false;
    const says = (route: Awaited<ReturnType<RealPlatform['route']>>) =>
      route && {
        subdomains: route.subdomains === true,
        projectDomain: route.projectDomain ?? null,
        protected: route.zeroTrust !== undefined,
      };
    const wanted = live && {
      subdomains: live.onPlatformDomain,
      projectDomain: hostname
        ? ({
            hostname,
            subdomains: live.subdomains,
            redirectsOldSubdomains: active,
          } satisfies ProjectDomainRoute)
        : null,
      protected: isProtected,
    };
    check(`route of ${slug}`, says(await platform.route(slug)), wanted);
    if (hostname) {
      check(`route of ${hostname}`, says(await platform.route(`domain:${hostname}`)), wanted);
    }
  }
  for (const hostname of HOSTNAMES) {
    if (!model.domains[hostname]) {
      check(`route of ${hostname}`, await platform.route(`domain:${hostname}`), null);
    }
  }
  return found;
}

const same = (first: unknown, second: unknown) => JSON.stringify(first) === JSON.stringify(second);

/** Every order of every selection of `items`. */
function ordersOf<T>(items: ReadonlyArray<T>): ReadonlyArray<ReadonlyArray<T>> {
  return [
    [],
    ...items.flatMap((item, index) =>
      ordersOf(items.filter((_, other) => other !== index)).map((rest) => [item, ...rest]),
    ),
  ];
}

/** Every state that the docs allow after a step. The order of simultaneous operations is open. */
async function allowedAfter(
  platform: RealPlatform,
  model: Model,
  { operation, also }: Step,
): Promise<ReadonlyArray<Model>> {
  if (!also) {
    return [expected(model, operation, await isCurrent(platform, operation))];
  }
  // A confirmation can be for an assignment that another operation ends or creates. An operation can
  // also be rejected because another one runs.
  return [true, false].flatMap((current) =>
    ordersOf([operation, ...also]).map((order) =>
      order.reduce((before, one) => expected(before, one, current), model),
    ),
  );
}

/** Runs one sequence. Returns the step after which something was wrong, and what. */
async function runSequence(seed: number, length: number): Promise<string | null> {
  const platform = await realPlatform();
  let model = await observedModel(platform);
  const steps = randomSteps(seed, length);
  for (const [index, step] of [
    ...steps,
    { operation: { do: 'scheduled run' } } as Step,
  ].entries()) {
    const allowed = await allowedAfter(platform, model, step);
    await platform.runStep(step);
    const settled = step.operation.do === 'scheduled run' && !step.also && !step.fails;
    if (settled) {
      // A setup that failed in the first run goes on in the next one.
      await platform.run(step.operation);
    }
    model = await observedModel(platform);
    const wrong = allowed.some((one) => same(one, model))
      ? await problems(platform, model, { settled })
      : [`${JSON.stringify(model)} instead of ${JSON.stringify(allowed[0])}`];
    if (wrong.length > 0) {
      return `seed ${seed}, step ${index} ${JSON.stringify(step)}: ${wrong.join('; ')}`;
    }
  }
  return null;
}

/** Each of these found a mistake in an earlier version of project domains. */
const SEEDS = [54, 59, 77, 84, 85, 110, 137, 146, 162, 204, 225, 281];

/** `VOID_DOMAIN_SEQUENCES=300` runs that many instead, from the seed in `VOID_DOMAIN_SEED`. */
const { VOID_DOMAIN_SEQUENCES, VOID_DOMAIN_SEED = '1' } = process.env;

it.each(
  VOID_DOMAIN_SEQUENCES
    ? Array.from(
        { length: Number(VOID_DOMAIN_SEQUENCES) },
        (_, index) => Number(VOID_DOMAIN_SEED) + index,
      )
    : SEEDS,
)(
  'does what the docs say in the random sequence of seed %i',
  async (seed) => {
    expect(await runSequence(seed, 12)).toBeNull();
  },
  30_000,
);
