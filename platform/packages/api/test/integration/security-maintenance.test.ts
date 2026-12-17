import { ne } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vite-plus/test';
import type { MockInstance } from 'vite-plus/test';
import type { ApiEnv } from '../../src/env.ts';
import { CF_API_BASE } from '../../src/provisioning/cloudflare-api.ts';
import { securityScannerNames } from '../../src/provisioning/security-scanner.ts';
import { securityScans } from '../../src/schema.ts';
import { runSecurityMaintenance } from '../../src/security/maintenance.ts';
import { runtimeCopyScriptName } from '../../src/security/runtime-copy-names.ts';
import { previewSecurityBackfill } from '../../src/security/sweeps.ts';
import { clearTables, setupEnv, teardownEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import {
  freshEntitlement,
  insertRunningScan,
  insertSecurityScan,
  saveSecurityPolicy,
  securityBindings,
  setProjectRule,
  setProjectType,
  storedLiveProject,
} from './security-fixtures.ts';

let env: TestEnv;
let fetchSpy: MockInstance<typeof fetch>;

beforeAll(async () => {
  env = await setupEnv();
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(env.db);
  vi.restoreAllMocks();
});

/** Fake Cloudflare API: the copy namespace lists `scripts`; every other call is empty. */
function cloudflare(scripts: Array<string> = []) {
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    const result = url.endsWith('/scripts') ? scripts.map((id) => ({ id })) : [];
    return Response.json({ success: true, errors: [], result });
  });
}

const onEnv = () => securityBindings(env) as unknown as ApiEnv['Bindings'];
const calls = () => fetchSpy.mock.calls.map(([input, init]) => `${init?.method ?? 'GET'} ${input}`);

// Hosted has the capability on with Scan Off: the hourly run must not list the account.
it('makes no Cloudflare call before the scanner was ever set up', async () => {
  cloudflare();
  const report = await runSecurityMaintenance(onEnv(), env.db, Date.now());
  expect(report).toMatchObject({ copiesReaped: 0, gatewayCosts: 0, probed: false });
  expect(fetchSpy).not.toHaveBeenCalled();
});

// Scan rows go with their project, so a copy can outlive every scan row.
it('sweeps left-over runtime copies once the scanner was set up, even with no scan row', async () => {
  await saveSecurityPolicy(env, { mode: 'disabled', entitlement: freshEntitlement() });
  const names = await securityScannerNames('void-api');
  const leftover = runtimeCopyScriptName(names.copyPrefix, 'ss_gone', 1);
  cloudflare([leftover]);
  const report = await runSecurityMaintenance(onEnv(), env.db, Date.now());
  expect(report).toMatchObject({ copiesReaped: 1 });
  const scripts = `${CF_API_BASE}/${env.CF_ACCOUNT_ID}/workers/dispatch/namespaces/${names.copyNamespace}/scripts`;
  expect(calls()).toContain(`DELETE ${scripts}/${leftover}?force=true`);
});

// Selected projects only: sweeps and backfill reach only Always projects, and no exposure scan runs.
it('sweeps, backfills and catches up only projects with the Always rule under Selected', async () => {
  await saveSecurityPolicy(env, {
    mode: 'selected',
    entitlement: freshEntitlement(),
    sweeps: { on: true, everyDays: 30 },
  });
  const chosen = await storedLiveProject(env, 'chosen-app');
  await setProjectRule(env, chosen.project.id, 'always');
  await storedLiveProject(env, 'other-app');
  // Skipped while protected and now public: `public` would queue an exposure scan for it.
  const exposed = await storedLiveProject(env, 'exposed-app');
  await insertSecurityScan(env, exposed.project.id, exposed.deployment.id, {
    status: 'skipped',
    status_reason: 'protected',
  });
  const backfill = await previewSecurityBackfill(env.db);
  expect(backfill).toMatchObject({ projects: 1, willQueue: 1, slugs: ['chosen-app'] });

  cloudflare();
  const report = await runSecurityMaintenance(onEnv(), env.db, Date.now(), {
    controller: { start: async () => ({ ok: true }), cancel: async () => {} },
    forget: async () => 0,
    poke: async () => {},
    probe: async () => {},
    reapCopies: async () => 0,
    gatewayCosts: async () => 0,
  });
  expect(report).toMatchObject({ sweepsQueued: 1, probed: false });
  const rows = await env.db
    .select({ project: securityScans.project_id, trigger: securityScans.trigger })
    .from(securityScans)
    .where(ne(securityScans.status, 'skipped'));
  expect(rows).toEqual([{ project: chosen.project.id, trigger: 'sweep' }]);
});

// A static or SPA site has no source code: no sweep, backfill or exposure scan reaches it.
it('leaves static and SPA sites out of sweeps, backfill and exposure catch-up', async () => {
  await saveSecurityPolicy(env, {
    mode: 'public',
    entitlement: freshEntitlement(),
    sweeps: { on: true, everyDays: 30 },
  });
  const worker = await storedLiveProject(env, 'worker-app');
  const site = await storedLiveProject(env, 'static-site');
  await setProjectType(env, site.project.id, 'static');
  await setProjectRule(env, site.project.id, 'always');
  // Skipped while protected and now public: a Worker app would get an exposure scan.
  const exposed = await storedLiveProject(env, 'exposed-spa');
  await setProjectType(env, exposed.project.id, 'spa');
  await insertSecurityScan(env, exposed.project.id, exposed.deployment.id, {
    status: 'skipped',
    status_reason: 'protected',
  });
  expect(await previewSecurityBackfill(env.db)).toMatchObject({
    projects: 1,
    slugs: ['worker-app'],
  });

  cloudflare();
  const report = await runSecurityMaintenance(onEnv(), env.db, Date.now(), {
    controller: { start: async () => ({ ok: true }), cancel: async () => {} },
    forget: async () => 0,
    poke: async () => {},
    probe: async () => {},
    reapCopies: async () => 0,
    gatewayCosts: async () => 0,
  });
  expect(report).toMatchObject({ sweepsQueued: 1 });
  const rows = await env.db
    .select({ project: securityScans.project_id, trigger: securityScans.trigger })
    .from(securityScans)
    .where(ne(securityScans.status, 'skipped'));
  expect(rows).toEqual([{ project: worker.project.id, trigger: 'sweep' }]);
});

// The reaper stops the container sooner than its hard cap; a refused stop is logged, not dropped.
it('logs a reaped scan whose cancel the controller refused', async () => {
  const { project, deployment } = await storedLiveProject(env, 'reaped-app');
  await insertRunningScan(env, 'ss_reaped', project.id, deployment.id, {
    lease_until: new Date(Date.now() - 1000).toISOString(),
  });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  cloudflare();
  const report = await runSecurityMaintenance(onEnv(), env.db, Date.now(), {
    controller: {
      start: async () => ({ ok: true }),
      cancel: async () => {
        throw new Error('http_500');
      },
    },
    forget: async () => {
      throw new Error('ledger unavailable');
    },
    poke: async () => {},
    probe: async () => {},
    reapCopies: async () => 0,
    gatewayCosts: async () => 0,
  });
  expect(report).toMatchObject({ reaped: 1 });
  expect(warn.mock.calls).toEqual([
    ['[security-scan] controller cancel failed', { scanId: 'ss_reaped', error: 'http_500' }],
    ['[security-scan] ledger forget failed', { scanId: 'ss_reaped', error: 'ledger unavailable' }],
  ]);
});
