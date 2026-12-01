import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vite-plus/test';
import type { MockInstance } from 'vite-plus/test';
import type { ApiEnv } from '../../src/env.ts';
import { CF_API_BASE } from '../../src/provisioning/cloudflare-api.ts';
import { securityScannerNames } from '../../src/provisioning/security-scanner.ts';
import { runSecurityMaintenance } from '../../src/security/maintenance.ts';
import { runtimeCopyScriptName } from '../../src/security/runtime-copy-names.ts';
import { clearTables, setupEnv, teardownEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { freshEntitlement, saveSecurityPolicy, securityBindings } from './security-fixtures.ts';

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
