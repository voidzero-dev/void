import { CloudflareApiError } from '@void/deploy-cloudflare/api';
import type { CloudflareApi } from '@void/deploy-cloudflare/api';
import { sleep } from '@void/deploy-core/async';
import { expect, it } from 'vite-plus/test';
import { ensureFallbackOrigin } from '../../src/provisioning/fallback-origin.ts';

const ENV = {
  CF_ZONE_ID: 'zone',
  PLATFORM_ZONE: JSON.stringify({ name: 'example.app', dedicated: false }),
  SITE_DOMAIN: 'example.app',
};
const ORIGIN = 'cname.example.app';
/** Turning custom domains on, by someone who confirmed that this sets the fallback origin. */
const SETS_IT = { isFeatureOn: false, canSet: true };

/** A zone that takes each answer in turn, and repeats the last one. */
function zone(...answers: Array<object | null>) {
  const requests: Array<string> = [];
  const api = {
    request: async (method: string, _path: string, options?: { json?: unknown }) => {
      requests.push(options?.json ? `${method} ${JSON.stringify(options.json)}` : method);
      return answers.length > 1 ? answers.shift() : answers[0];
    },
  } as unknown as CloudflareApi;
  return { api, requests };
}

it('sets the fallback origin and waits until Cloudflare uses it', async () => {
  const { api, requests } = zone(
    null,
    { origin: ORIGIN, status: 'initializing' },
    { origin: ORIGIN, status: 'pending_deployment' },
    { origin: ORIGIN, status: 'active' },
  );
  await ensureFallbackOrigin(api, ENV, { ...SETS_IT, pollMs: 0 });
  expect(requests).toEqual(['GET', `PUT {"origin":"${ORIGIN}"}`, 'GET', 'GET']);
});

it('sets it when Cloudflare answers that the zone has none', async () => {
  const requests: Array<string> = [];
  const api = {
    request: async (method: string) => {
      requests.push(method);
      if (method === 'GET') {
        throw new CloudflareApiError('Not found', { status: 404 });
      }
      return { origin: ORIGIN, status: 'active' };
    },
  } as unknown as CloudflareApi;
  await ensureFallbackOrigin(api, ENV, SETS_IT);
  expect(requests).toEqual(['GET', 'PUT']);
});

it('changes nothing when it is already active', async () => {
  const { api, requests } = zone({ origin: ORIGIN, status: 'active' });
  await ensureFallbackOrigin(api, ENV, SETS_IT);
  expect(requests).toEqual(['GET']);
});

it.each(['deployment_timed_out', 'deletion_timed_out', 'pending_deletion'])(
  'sets it again after %s',
  async (status) => {
    const { api, requests } = zone(
      { origin: ORIGIN, status, errors: ['Origin should be a proxied record'] },
      { origin: ORIGIN, status: 'initializing' },
      { origin: ORIGIN, status: 'active' },
    );
    await ensureFallbackOrigin(api, ENV, { ...SETS_IT, waitMs: 1000, pollMs: 0 });
    expect(requests).toEqual(['GET', `PUT {"origin":"${ORIGIN}"}`, 'GET']);
  },
);

it("only waits while Cloudflare sets it up, so it doesn't start over", async () => {
  const { api, requests } = zone(
    { origin: ORIGIN, status: 'pending_deployment' },
    { origin: ORIGIN, status: 'active' },
  );
  await ensureFallbackOrigin(api, ENV, { ...SETS_IT, pollMs: 0 });
  expect(requests).toEqual(['GET', 'GET']);
});

it('stops a check that is still running when the wait is over', async () => {
  let aborted = false;
  const answers = [
    Promise.resolve({ origin: ORIGIN, status: 'initializing' }),
    // Cloudflare says that it's active, but only after the wait.
    sleep(200).then(() => ({ origin: ORIGIN, status: 'active' })),
  ];
  const api = {
    request: (_method: string, _path: string, options?: { signal?: AbortSignal }) => {
      options?.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      return answers.shift();
    },
  } as unknown as CloudflareApi;
  await expect(
    ensureFallbackOrigin(api, ENV, { ...SETS_IT, waitMs: 20, pollMs: 0 }),
  ).rejects.toMatchObject({
    status: 409,
    message: expect.stringContaining('Cloudflare is still setting up'),
  });
  expect(aborted).toBe(true);
});

it("names another fallback origin and doesn't replace it", async () => {
  const { api, requests } = zone({ origin: 'shops.example.app', status: 'active' });
  await expect(ensureFallbackOrigin(api, ENV, SETS_IT)).rejects.toMatchObject({
    status: 409,
    message: expect.stringMatching(
      /Custom domains are still off\. Another service probably uses shops\.example\.app\. If you change the fallback origin, Cloudflare sends that service's requests to Void\./,
    ),
  });
  expect(requests).toEqual(['GET']);
});

it("says what Cloudflare needs when it doesn't become active", async () => {
  // As Cloudflare documents it, without a period.
  const error = 'Origin should be a proxied A/AAAA/CNAME dns record';
  const rejected = zone(null, { origin: ORIGIN, status: 'initializing', errors: [error] });
  await expect(
    ensureFallbackOrigin(rejected.api, ENV, { ...SETS_IT, waitMs: 0, pollMs: 0 }),
  ).rejects.toMatchObject({
    status: 409,
    message: expect.stringContaining(`${error}. Custom domains are still off.`),
  });

  // The reason can come later than the answer to the change.
  const later = zone(
    null,
    { origin: ORIGIN, status: 'initializing' },
    { origin: ORIGIN, status: 'initializing', errors: [error] },
  );
  await expect(
    ensureFallbackOrigin(later.api, ENV, { ...SETS_IT, waitMs: 50, pollMs: 1 }),
  ).rejects.toMatchObject({ status: 409, message: expect.stringContaining(error) });

  const slow = zone(null, { origin: ORIGIN, status: 'pending_deployment' });
  await expect(
    ensureFallbackOrigin(slow.api, ENV, { ...SETS_IT, waitMs: 0, pollMs: 0 }),
  ).rejects.toMatchObject({ status: 409, message: expect.stringContaining('Try again') });
});
