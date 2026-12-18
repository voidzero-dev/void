import { resolve } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';

const script = resolve(import.meta.dirname, '../../../scripts/security-smoke-test.ts');
const staging = 'https://api.staging.void.cloud';
const scratch = 'https://api.platform.example.test';

async function run(env: Record<string, string>, preload: string) {
  return await spawnAsync(
    process.execPath,
    ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, script],
    {
      encoding: 'utf8',
      timeout: 20_000,
      env: {
        ...process.env,
        SECURITY_SMOKE_API_URL: '',
        SECURITY_SMOKE_CONFIRM: '',
        VOID_TOKEN: '',
        CF_ACCESS_CLIENT_ID: '',
        CF_ACCESS_CLIENT_SECRET: '',
        ...env,
      },
    },
  );
}

describe('security smoke target guards', () => {
  const noNetwork = `globalThis.fetch = async () => { throw new Error('NETWORK_USED'); };`;

  it.each([
    [{}, 'Set SECURITY_SMOKE_API_URL'],
    [{ SECURITY_SMOKE_API_URL: 'https://api.void.cloud' }, 'never runs against the hosted'],
    [{ SECURITY_SMOKE_API_URL: 'https://api.void.cloud:443/' }, 'never runs against the hosted'],
    [{ SECURITY_SMOKE_API_URL: 'https://void.cloud' }, 'never runs against the hosted'],
    [
      { SECURITY_SMOKE_API_URL: 'https://api.void.cloud.' },
      'must not end its host name with a dot',
    ],
    [{ SECURITY_SMOKE_API_URL: 'https://admin.void.cloud' }, 'never runs against the hosted'],
    [{ SECURITY_SMOKE_API_URL: 'http://api.platform.example.test' }, 'must be an https origin'],
    [{ SECURITY_SMOKE_API_URL: `${scratch}/v1` }, 'must be an https origin'],
    [{ SECURITY_SMOKE_API_URL: 'https://user:pw@api.platform.example.test' }, 'must be an https'],
    [{ SECURITY_SMOKE_API_URL: scratch }, `Set SECURITY_SMOKE_CONFIRM=${scratch}`],
    [
      { SECURITY_SMOKE_API_URL: scratch, SECURITY_SMOKE_CONFIRM: staging },
      'SECURITY_SMOKE_CONFIRM',
    ],
    [{ SECURITY_SMOKE_API_URL: scratch, SECURITY_SMOKE_CONFIRM: scratch }, 'Set VOID_TOKEN'],
  ])('refuses %j before any network call', async (env, message) => {
    const result = await run(env, noNetwork);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(`${result.stdout}${result.stderr}`).not.toContain('NETWORK_USED');
  });

  it('refuses a hosted platform that is not staging, logs out, and never prints a token', async () => {
    // Every body echoes the request, so a leaked token would show up in the output.
    const preload = `globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      const echo = init.headers.Authorization + ' ' + (init.body ?? '');
      if (init.method === 'POST' && path === '/operator/v1/session') return Response.json({ token: 'op-SECRET-1', echo });
      if (init.method === 'GET' && path === '/operator/v1/session') return Response.json({ capabilities: { securityAudits: true }, hostedWorkerOperations: true, echo });
      if (path === '/operator/v1/session/logout') { console.log('LOGOUT ' + (init.headers.Authorization === 'Bearer op-SECRET-1')); return Response.json({ ok: true }); }
      return Response.json({ error: echo }, { status: 500 });
    };`;
    const result = await run(
      {
        SECURITY_SMOKE_API_URL: scratch,
        SECURITY_SMOKE_CONFIRM: scratch,
        VOID_TOKEN: 'user-SECRET-0',
      },
      preload,
    );
    const output = `${result.stdout}${result.stderr}`;
    expect(result.status).toBe(1);
    expect(output).toContain('is a hosted platform but not staging. Nothing was changed.');
    expect(output).toContain('LOGOUT true');
    expect(output).not.toContain('SECRET');
    expect(output).not.toContain('/projects');
  });
});
