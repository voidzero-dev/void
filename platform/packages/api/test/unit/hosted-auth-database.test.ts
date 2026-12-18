import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { spawnAsync } from '../../../../../test/child-process.ts';
import { hostedAuthDatabaseArgs } from '../../scripts/hosted-auth-database.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('stops the hosted rollout before migrations when it cannot check Hyperdrive', async () => {
  const run = await spawnAsync(
    process.execPath,
    [
      fileURLToPath(new URL('../../../../scripts/wrangler-deploy.ts', import.meta.url)),
      '--preflight',
      '--env',
      'staging',
    ],
    {
      env: { ...process.env, EMAIL_SIGNING_SECRET: 'x'.repeat(32), CLOUDFLARE_API_TOKEN: '' },
      encoding: 'utf8',
    },
  );
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('CLOUDFLARE_API_TOKEN');
});

it.each([
  ['staging', '7cde35825e6249d0b60b9de69feb29dd'],
  ['production', '7bd6b2a606a347819ad3421867840736'],
] as const)(
  'only attests to uncached authentication after checking the %s API binding',
  async (env, id) => {
    vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'test-account');
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'test-token');
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    for (const result of [
      { id },
      { id, caching: { disabled: false } },
      { id: 'other', caching: { disabled: true } },
    ]) {
      fetchMock.mockResolvedValueOnce(Response.json({ success: true, result }));
      await expect(hostedAuthDatabaseArgs(env)).rejects.toThrow('Disable query caching');
    }
    fetchMock.mockResolvedValueOnce(
      Response.json({ success: true, result: { id, caching: { disabled: true } } }),
    );
    expect(await hostedAuthDatabaseArgs(env)).toEqual([
      '--var',
      'PLATFORM_AUTH_DATABASE_UNCACHED:true',
    ]);
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(
      `https://api.cloudflare.com/client/v4/accounts/test-account/hyperdrive/configs/${id}`,
    );
  },
);
