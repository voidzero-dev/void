import { createHmac, hkdfSync } from 'node:crypto';
import { ProxyKeyring } from '@void/platform/platform-key';
import { describe, expect, it, vi } from 'vite-plus/test';
import {
  ensurePeopleRoot,
  isPeopleActor,
  PEOPLE_ACTOR_LENGTH,
  PEOPLE_ROOT_KV_KEY,
  peopleActor,
  peopleProjectKey,
  readPeopleRoot,
} from '../../src/people-actor.ts';
import { deriveAiUsageTag, deriveProxyToken } from '../../src/proxy-token.ts';
import { ensureUsageSigningKey, USAGE_SIGNING_KEY_KV_KEY } from '../../src/usage-auth.ts';

const SECRET = 'test-secret-key';
const PROJECT = 'proj_000000000001';
const OTHER_PROJECT = 'proj_000000000002';
const SUB = '6f5c1a2e-0000-4000-8000-000000000001';

function memoryKv(seed: Record<string, string> = {}) {
  const values = new Map(Object.entries(seed));
  const get = vi.fn(async (key: string, _options?: unknown) => values.get(key) ?? null);
  const put = vi.fn(async (key: string, value: string) => {
    values.set(key, value);
  });
  return Object.assign({ get, put } as unknown as KVNamespace, { values, get, put });
}

async function actorFor(root: string, projectId: string, generation: number, sub: string) {
  return peopleActor(await peopleProjectKey(root, projectId, generation), sub);
}

/** The spec (design doc 0108), written with node:crypto apart from the module. */
function expectedActor(jwtSecret: string, projectId: string, generation: number, sub: string) {
  const root = createHmac('sha256', jwtSecret)
    .update('void-platform:people-actor:v1')
    .digest('base64url');
  const projectKey = new Uint8Array(
    hkdfSync('sha256', root, 'void-people-actor', `v1:${projectId}:${generation}`, 32),
  );
  return {
    root,
    actor: createHmac('sha256', projectKey)
      .update(`access:${sub}`)
      .digest()
      .subarray(0, 16)
      .toString('base64url'),
  };
}

describe('people root', () => {
  it('is written once from JWT_SECRET and read back with a 60 s cache', async () => {
    const kv = memoryKv();
    const root = await ensurePeopleRoot(kv, SECRET);
    expect(root).toBe(expectedActor(SECRET, PROJECT, 1, SUB).root);
    expect(kv.values.get(PEOPLE_ROOT_KV_KEY)).toBe(root);
    expect(await ensurePeopleRoot(kv, SECRET)).toBe(root);
    expect(kv.put).toHaveBeenCalledTimes(1);

    expect(await readPeopleRoot(kv)).toBe(root);
    expect(kv.get).toHaveBeenLastCalledWith(PEOPLE_ROOT_KV_KEY, { cacheTtl: 60 });
    expect(await readPeopleRoot(memoryKv())).toBeNull();
  });

  it('comes back the same after a wipe and keeps a stored value', async () => {
    const root = await ensurePeopleRoot(memoryKv(), SECRET);
    expect(await ensurePeopleRoot(memoryKv(), SECRET)).toBe(root);
    const stored = memoryKv({ [PEOPLE_ROOT_KV_KEY]: 'stored-root' });
    expect(await ensurePeopleRoot(stored, SECRET)).toBe('stored-root');
    expect(stored.put).not.toHaveBeenCalled();
  });

  it('differs from the usage signing key made from the same secret', async () => {
    const kv = memoryKv();
    const root = await ensurePeopleRoot(kv, SECRET);
    const usageKey = await ensureUsageSigningKey(kv, SECRET);
    expect(PEOPLE_ROOT_KV_KEY).not.toBe(USAGE_SIGNING_KEY_KV_KEY);
    expect(root).not.toBe(usageKey);
  });

  it('passes a KV error through so the switch can answer 503', async () => {
    const kv = memoryKv();
    kv.put.mockRejectedValueOnce(new Error('kv down'));
    await expect(ensurePeopleRoot(kv, SECRET)).rejects.toThrow('kv down');
  });
});

describe('people actor', () => {
  it('matches the spec and is 22 base64url characters', async () => {
    const { root, actor } = expectedActor(SECRET, PROJECT, 1, SUB);
    const made = await actorFor(root, PROJECT, 1, SUB);
    expect(made).toBe(actor);
    // Pinned so a change to the derivation can never change every code silently.
    expect(root).toBe('bztADxYw85U9t8kYZuYA8P-ukhJwKODlwMf5dEduf0E');
    expect(made).toBe('VoQt7V5c9igRVFf3YlcExw');
    expect(made).toHaveLength(PEOPLE_ACTOR_LENGTH);
    expect(isPeopleActor(made)).toBe(true);
    expect(await actorFor(root, PROJECT, 1, SUB)).toBe(made);
  });

  it('differs per project, generation, root and sub', async () => {
    const root = await ensurePeopleRoot(memoryKv(), SECRET);
    const base = await actorFor(root, PROJECT, 1, SUB);
    const others = [
      await actorFor(root, OTHER_PROJECT, 1, SUB),
      await actorFor(root, PROJECT, 2, SUB),
      await actorFor(await ensurePeopleRoot(memoryKv(), 'other-secret'), PROJECT, 1, SUB),
      await actorFor(root, PROJECT, 1, `${SUB}x`),
    ];
    expect(new Set([base, ...others]).size).toBe(5);
  });

  it('shares no bytes with the proxy token or the AI usage tag', async () => {
    const root = await ensurePeopleRoot(memoryKv(), SECRET);
    const actor = await actorFor(root, PROJECT, 1, SUB);
    const keyring = ProxyKeyring.fromRoot(SECRET);
    const token = await deriveProxyToken(keyring, PROJECT, 1);
    const tag = await deriveAiUsageTag(keyring, PROJECT);
    expect(token).not.toContain(actor);
    expect(tag).not.toContain(actor);
    expect(token.slice(2, 2 + PEOPLE_ACTOR_LENGTH)).not.toBe(actor);
  });

  it('refuses an empty sub, a bad generation and an empty project id', async () => {
    const root = await ensurePeopleRoot(memoryKv(), SECRET);
    const key = await peopleProjectKey(root, PROJECT, 1);
    await expect(peopleActor(key, '')).rejects.toThrow('non-empty sub');
    for (const generation of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => peopleProjectKey(root, PROJECT, generation)).toThrow(RangeError);
    }
    expect(() => peopleProjectKey(root, '', 1)).toThrow('project id');
    expect(() => peopleProjectKey('', PROJECT, 1)).toThrow('root');
  });
});

describe('isPeopleActor', () => {
  it('takes only the shape peopleActor gives', () => {
    expect(isPeopleActor('AAAAAAAAAAAAAAAAAAAAAA')).toBe(true);
    expect(isPeopleActor('abcdefghij-_0123456789w')).toBe(false); // 23 characters
    expect(isPeopleActor('abcdefghij-_012345678w')).toBe(true);
    expect(isPeopleActor('abcdefghij-_012345678B')).toBe(false); // not a 16-byte end
    expect(isPeopleActor('abcdefghij+/012345678A')).toBe(false);
    expect(isPeopleActor('abcdefghij==012345678A')).toBe(false);
    expect(isPeopleActor('')).toBe(false);
    expect(isPeopleActor(null)).toBe(false);
    expect(isPeopleActor(22)).toBe(false);
  });
});
