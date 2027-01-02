import { eq } from 'drizzle-orm';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vite-plus/test';
import { getActiveDeployment, suspendUser } from '../../src/db.ts';
import { queueRouteKey } from '../../src/routing-records.ts';
import { setProjectsRoutingSuspension } from '../../src/routing.ts';
import { users } from '../../src/schema.ts';
import { reconcileProjectZeroTrust } from '../../src/zero-trust/project.ts';
import { clearTables, setupEnv, teardownEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import {
  createProjectDomainPlatform,
  operatorApi,
  operatorDomains,
} from './project-domain-fixture.ts';
import { OWN } from './project-domain-zone.ts';

let env: TestEnv;

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(async () => {
  await teardownEnv();
});
beforeEach(async () => {
  await clearTables(env.db);
  for (const key of ['previews', `domain:${OWN}`]) {
    await env.ROUTING.delete(key);
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type ProjectRoute = Readonly<{
  version: string;
  subdomains?: boolean;
  projectDomain?: Readonly<{ subdomains: boolean }>;
  limits: Readonly<{ cpuMs: number }>;
}>;

/** The two deployments differ in everything that their routes take from the manifest. */
const EARLIER = { subdomains: false, cpuMs: 7 };
const LATER = { subdomains: true, cpuMs: 9 };

/** What updates the routes of a project without a deploy. */
const WRITERS = ['Zero Trust', 'plan', 'suspension'] as const;
const MOMENTS = ['before the route changes', 'while it changes', 'after it changed'] as const;
const SWITCHES = [
  { change: 'turns on subdomains', previous: EARLIER, next: LATER },
  // With a domain of its own, the project has other route fields.
  { change: 'turns off subdomains of a separate domain', previous: LATER, next: EARLIER },
];

/** Runs `work` once a deploy has begun to go live and before it changes the route. */
function atCutover(projectId: string, work: () => Promise<void>): void {
  // The fixture watches transactions already.
  const transaction = vi.mocked(env.db.transaction).getMockImplementation()!;
  let begun = false;
  vi.spyOn(env.db, 'transaction').mockImplementation(async (change, config) => {
    if (!begun && (await getActiveDeployment(env.db, projectId))?.status === 'cutover') {
      begun = true;
      await work();
    }
    return transaction(change, config);
  });
}

describe('a route that is updated while the project switches to another deployment', () => {
  const cases = WRITERS.flatMap((writer) =>
    MOMENTS.flatMap((moment) =>
      SWITCHES.flatMap((change) =>
        (['deploy', 'rollback'] as const).flatMap((how) =>
          [false, true].map((fails) => ({ writer, moment, ...change, how, fails })),
        ),
      ),
    ),
  );

  it.each(cases)(
    '$writer $moment: a $how that $change (fails: $fails)',
    { timeout: 60_000 },
    async ({ writer, moment, previous, next, how, fails }) => {
      const domain = previous.subdomains ? OWN : null;
      const fixture = await createProjectDomainPlatform(env, { worker: true });
      const request = await operatorApi(env, fixture);
      const deploy = ({ subdomains, cpuMs }: typeof EARLIER) =>
        fixture.deploy(subdomains, {
          limits: { cpuMs },
          queues: [{ name: 'emails', bindingName: 'QUEUE_EMAILS' }],
        });
      const target = how === 'rollback' ? await deploy(next) : null;
      const live = await deploy(previous);
      if (domain) {
        await (await operatorDomains(env, fixture)).assign('previews');
      }

      const update = async () => {
        const succeed = async (path: string, body: object) =>
          expect(await request(`users/${fixture.user.id}/${path}`, body)).toMatchObject({
            status: 200,
          });
        if (writer === 'Zero Trust') {
          await reconcileProjectZeroTrust(fixture.bindings, env.db, fixture.project.id).catch(
            // It waits for the routes to be those of the deployment in cutover.
            (error: unknown) =>
              expect(String(error)).toContain("doesn't return the current routing of"),
          );
        }
        if (writer === 'plan') {
          await succeed('plan', { plan: 'pro' });
        }
        if (writer === 'suspension') {
          // An administrator's suspension stops the deploy, and one for the usage doesn't.
          await suspendUser(env.db, fixture.user.id, 'requests_exceeded');
          await setProjectsRoutingSuspension(
            env.ROUTING,
            env.db,
            [{ ...fixture.project, user_id: fixture.user.id }],
            { op: 'suspend', reason: 'requests_exceeded', force: false },
          );
        }
      };
      let updated: Promise<void> | undefined;
      /** Starts the update once, at the given moment. */
      const updateAt = async (now: (typeof MOMENTS)[number]) => {
        if (now === moment && !updated) {
          updated = update();
          // The project is locked while its route changes, so the update waits until the end of that.
          if (now !== 'while it changes') {
            await updated;
          }
        }
      };
      let onRouteChange = () => {};
      const put = env.ROUTING.put.bind(env.ROUTING);
      vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, value, options) => {
        if (key.startsWith('cutover-ready:')) {
          await updateAt('after it changed');
          if (fails) {
            throw new Error('injected failure');
          }
        }
        if (key === 'previews') {
          onRouteChange();
          await updateAt('while it changes');
        }
        await put(key, value, options);
      });
      if (how === 'deploy') {
        atCutover(fixture.project.id, () => updateAt('before the route changes'));
      } else {
        // The fixture watches transactions already.
        const transaction = vi.mocked(env.db.transaction).getMockImplementation()!;
        let running: 'waits' | 'updates' | 'rolls back' | 'changed the route' | 'ended' = 'waits';
        onRouteChange = () => {
          running = running === 'rolls back' ? 'changed the route' : running;
        };
        vi.spyOn(env.db, 'transaction').mockImplementation(async (work, config) => {
          if (running === 'waits' && (await getActiveDeployment(env.db, fixture.project.id))) {
            running = 'updates';
            await updateAt('before the route changes');
            running = 'rolls back';
          }
          let changed = false;
          try {
            return await transaction(async (tx) => {
              const result = await work(tx);
              changed = running === 'changed the route';
              if (changed) {
                running = 'ended';
                if (fails) {
                  throw new Error('injected failure');
                }
              }
              return result;
            }, config);
          } finally {
            if (changed) {
              await updateAt('after it changed');
            }
          }
        });
      }

      // Zero Trust can't finish while the route isn't for the deployment in cutover, and a deploy
      // doesn't publish a route before it has.
      const stays =
        fails ||
        (how === 'deploy' && writer === 'Zero Trust' && moment === 'before the route changes');
      const switching = target ? fixture.rollback(target) : deploy(next);
      await (stays ? expect(switching).rejects.toThrow() : switching);
      expect(updated).toBeDefined();
      await updated;

      const deployment = await fixture.live();
      expect(deployment?.id === live).toBe(stays);
      const serves = stays ? previous : next;
      const [owner] = await env.db.select().from(users).where(eq(users.id, fixture.user.id));
      expect(owner.plan).toBe(writer === 'plan' ? 'pro' : 'free');
      for (const key of ['previews', ...(domain ? [`domain:${domain}`] : [])]) {
        const route = JSON.parse((await env.ROUTING.get(key))!) as ProjectRoute;
        expect(route).toMatchObject({
          version: deployment?.id,
          limits: { cpuMs: serves.cpuMs, subRequests: owner.plan === 'pro' ? 1000 : 50 },
          ...(domain ? { projectDomain: { subdomains: serves.subdomains } } : {}),
        });
        expect(route.subdomains === true).toBe(!domain && serves.subdomains);
        expect('suspended' in route).toBe(writer === 'suspension');
      }
      const queueKey = queueRouteKey(fixture.project.id, 'emails');
      expect(JSON.parse((await env.ROUTING.get(queueKey))!)).toMatchObject({
        workerName: `user-previews-${deployment?.id}`,
        limits: { cpuMs: serves.cpuMs, subRequests: owner.plan === 'pro' ? 1000 : 50 },
      });
    },
  );
});

it('gives a route without a deployment ID the settings of the live deployment', async () => {
  const fixture = await createProjectDomainPlatform(env, { worker: true });
  const request = await operatorApi(env, fixture);
  await fixture.deploy(false, { limits: { cpuMs: 7 } });
  const legacy = JSON.stringify({ workerName: 'user-previews', projectId: fixture.project.id });
  await env.ROUTING.put('previews', legacy);

  let during: unknown;
  atCutover(fixture.project.id, async () => {
    await request(`users/${fixture.user.id}/plan`, { plan: 'pro' });
    during = JSON.parse((await env.ROUTING.get('previews'))!);
  });
  await fixture.deploy(true, { limits: { cpuMs: 9 } });

  expect(during).toEqual({
    ...(JSON.parse(legacy) as object),
    userId: fixture.user.id,
    limits: { cpuMs: 7, subRequests: 1000 },
  });
});

it.each(['deploy', 'rollback'] as const)(
  'does not write the route when a %s fails before it changed the route',
  async (how) => {
    const fixture = await createProjectDomainPlatform(env, { worker: true });
    const target = await fixture.deploy(true);
    await fixture.deploy(false);
    // An undo that wrote this route would add the owner and the limits.
    const {
      userId: _userId,
      limits: _limits,
      ...route
    } = JSON.parse((await env.ROUTING.get('previews'))!) as Record<string, unknown>;
    await env.ROUTING.put('previews', JSON.stringify(route));

    let attempts = 0;
    const put = env.ROUTING.put.bind(env.ROUTING);
    vi.spyOn(env.ROUTING, 'put').mockImplementation(async (key, value, options) => {
      if (key === 'previews') {
        attempts += 1;
        throw new Error('injected failure');
      }
      await put(key, value, options);
    });
    await expect(
      how === 'deploy' ? fixture.deploy(true) : fixture.rollback(target),
    ).rejects.toThrow();

    expect(attempts).toBe(1);
    expect(await env.ROUTING.get('previews')).toBe(JSON.stringify(route));
  },
);
