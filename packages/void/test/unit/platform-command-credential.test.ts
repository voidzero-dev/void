import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import { createDefaultRunWrangler, provisionEnv } from '../../src/cli/provision.ts';

afterEach(() => vi.unstubAllEnvs());

it.each(['linux', 'win32'] as const)(
  'pins an explicit token and removes conflicting credentials on %s',
  (platform) => {
    for (const key of [
      'CLOUDFLARE_API_TOKEN',
      'CF_API_TOKEN',
      'CLOUDFLARE_API_KEY',
      'CF_API_KEY',
      'CLOUDFLARE_EMAIL',
      'CF_EMAIL',
    ]) {
      vi.stubEnv(key, 'ambient');
      if (platform === 'win32') {
        vi.stubEnv(key.toLowerCase(), 'ambient');
      }
    }
    const env = provisionEnv({ accountId: 'account', apiToken: 'selected-manager', platform });
    expect(env.CLOUDFLARE_API_TOKEN).toBe('selected-manager');
    for (const key of [
      'CF_API_TOKEN',
      'CLOUDFLARE_API_KEY',
      'CF_API_KEY',
      'CLOUDFLARE_EMAIL',
      'CF_EMAIL',
    ]) {
      expect(env[key]).toBeUndefined();
    }
    if (platform === 'win32') {
      expect(env.cloudflare_api_token).toBeUndefined();
    }
    expect(process.env.CLOUDFLARE_API_TOKEN).toBe('ambient');
  },
);

it('sends the selected token, not ambient credentials, from an in-process operation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'void-platform-credential-'));
  const requests: Array<{ url: string; authorization: string | null; key: string | null }> = [];
  vi.stubEnv('CLOUDFLARE_API_TOKEN', 'ambient');
  vi.stubEnv('CLOUDFLARE_API_KEY', 'ambient-key');
  vi.stubEnv('CLOUDFLARE_EMAIL', 'ambient@example.com');
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    requests.push({
      url: String(input),
      authorization: headers.get('authorization'),
      key: headers.get('x-auth-key'),
    });
    return Response.json({ success: true, errors: [], messages: [], result: { name: 'assets' } });
  });
  try {
    const run = createDefaultRunWrangler(directory);
    const result = await run(
      { type: 'r2.bucket.info', name: 'assets' },
      {
        accountId: 'account',
        apiBaseUrl: 'https://api.cloudflare.test/client/v4',
        apiToken: 'selected-manager',
      },
    );
    expect(result).toMatchObject({ status: 0, data: { name: 'assets' } });
    expect(requests).toEqual([
      {
        url: 'https://api.cloudflare.test/client/v4/accounts/account/r2/buckets/assets',
        authorization: 'Bearer selected-manager',
        key: null,
      },
    ]);
  } finally {
    vi.unstubAllGlobals();
    await rm(directory, { recursive: true, force: true });
  }
});
