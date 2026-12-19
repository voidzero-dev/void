import { PEOPLE_ROOT_KV_KEY, peopleActor, peopleProjectKey } from '@voidcloud/api/people-actor';
import { projectPeopleKey } from '@voidcloud/api/routing-records';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { CONTENT_CLASS } from '../../src/content-class.ts';
import {
  MAX_AREA_BYTES,
  PEOPLE_DEADLINE_MS,
  clearPeopleCache,
  parsePeopleGeneration,
  peopleArea,
  peopleFields,
} from '../../src/people.ts';

const ROOT = 'people-root-for-tests';
const PROJECT = 'proj_people';
const SUB = 'alice-id';

type Read = (key: string) => Promise<string | null>;

/** A ROUTING double: the marker and root answer through `read`. */
function routing(read: Read) {
  const get = vi.fn(async (key: string, _options?: unknown) => read(key));
  return { env: { ROUTING: { get } as unknown as KVNamespace }, get };
}

function markerReads(get: ReturnType<typeof routing>['get']): number {
  return get.mock.calls.filter(([key]) => key === projectPeopleKey(PROJECT)).length;
}

async function expectedActor(generation: number, root = ROOT): Promise<string> {
  return peopleActor(await peopleProjectKey(root, PROJECT, generation), SUB);
}

beforeEach(() => {
  clearPeopleCache();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearPeopleCache();
});

describe('people marker and root', () => {
  it('reads the generation from the marker and hashes the sub under it', async () => {
    const { env, get } = routing(async (key) =>
      key === projectPeopleKey(PROJECT) ? '3' : key === PEOPLE_ROOT_KV_KEY ? ROOT : null,
    );

    const fields = await peopleFields(env, PROJECT, { sub: SUB, area: '/docs' });

    expect(fields).toEqual({ actor: await expectedActor(3), peopleGeneration: 3, area: '/docs' });
    expect(fields.actor).toHaveLength(22);
    // Both reads use the edge cache, like the analytics setting.
    expect(get).toHaveBeenCalledWith(projectPeopleKey(PROJECT), { cacheTtl: 60 });
    expect(get).toHaveBeenCalledWith(PEOPLE_ROOT_KV_KEY, { cacheTtl: 60 });
  });

  it('takes only a whole number of 1 or more as a generation', async () => {
    expect(parsePeopleGeneration('1')).toBe(1);
    expect(parsePeopleGeneration('42')).toBe(42);
    expect(parsePeopleGeneration('999999999999999')).toBe(999_999_999_999_999);
    for (const bad of [null, '', '0', '03', '-1', '+1', '1.5', ' 3', '3 ', 'x', '1e3']) {
      expect(parsePeopleGeneration(bad)).toBeNull();
    }
    // Longer than a safe integer can always hold.
    expect(parsePeopleGeneration('1000000000000000')).toBeNull();

    const { env } = routing(async (key) =>
      key === projectPeopleKey(PROJECT) ? '03' : key === PEOPLE_ROOT_KV_KEY ? ROOT : null,
    );
    await expect(peopleFields(env, PROJECT, { sub: SUB })).resolves.toEqual({});
  });

  it('gives nothing without a marker and caches that for 60 seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 11, 15, 10));
    let marker: string | null = null;
    const { env, get } = routing(async (key) =>
      key === projectPeopleKey(PROJECT) ? marker : key === PEOPLE_ROOT_KV_KEY ? ROOT : null,
    );

    await expect(peopleFields(env, PROJECT, { sub: SUB })).resolves.toEqual({});
    // No marker: the root is not read at all.
    expect(get).toHaveBeenCalledTimes(1);

    marker = '1';
    vi.setSystemTime(Date.UTC(2026, 11, 15, 10, 0, 59));
    await expect(peopleFields(env, PROJECT, { sub: SUB })).resolves.toEqual({});
    expect(markerReads(get)).toBe(1);

    vi.setSystemTime(Date.UTC(2026, 11, 15, 10, 1, 1));
    await expect(peopleFields(env, PROJECT, { sub: SUB })).resolves.toEqual({
      actor: await expectedActor(1),
      peopleGeneration: 1,
    });
    expect(markerReads(get)).toBe(2);
  });

  it('counts a failed marker read as off, logs the project only and does not cache it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let fail = true;
    const { env, get } = routing(async (key) => {
      if (key === projectPeopleKey(PROJECT)) {
        if (fail) {
          throw new Error(`KV down while reading for ${SUB}`);
        }
        return '2';
      }
      return key === PEOPLE_ROOT_KV_KEY ? ROOT : null;
    });

    await expect(peopleFields(env, PROJECT, { sub: SUB })).resolves.toEqual({});
    expect(error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(error.mock.calls)).toContain(PROJECT);
    expect(JSON.stringify(error.mock.calls)).not.toContain(SUB);

    fail = false;
    await expect(peopleFields(env, PROJECT, { sub: SUB })).resolves.toMatchObject({
      peopleGeneration: 2,
    });
    expect(markerReads(get)).toBe(2);
  });

  it('gives nothing when the marker read is still pending at the deadline', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let answer: (value: string | null) => void = () => {};
    const { env, get } = routing((key) =>
      key === projectPeopleKey(PROJECT)
        ? new Promise((resolve) => {
            answer = resolve;
          })
        : Promise.resolve(key === PEOPLE_ROOT_KV_KEY ? ROOT : null),
    );

    let settled: unknown;
    void peopleFields(env, PROJECT, { sub: SUB }).then((fields) => (settled = fields));
    await vi.advanceTimersByTimeAsync(PEOPLE_DEADLINE_MS - 1);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toEqual({});
    expect(JSON.stringify(warn.mock.calls)).toContain(PROJECT);

    // The late answer is still cached for the next request.
    answer('4');
    await vi.advanceTimersByTimeAsync(0);
    await expect(peopleFields(env, PROJECT, { sub: SUB })).resolves.toMatchObject({
      peopleGeneration: 4,
    });
    expect(markerReads(get)).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives nothing while the root is missing', async () => {
    const { env, get } = routing(async (key) => (key === projectPeopleKey(PROJECT) ? '1' : null));

    await expect(peopleFields(env, PROJECT, { sub: SUB, area: '/' })).resolves.toEqual({});
    expect(get).toHaveBeenCalledWith(PEOPLE_ROOT_KV_KEY, { cacheTtl: 60 });
  });

  it('reads the root once per isolate for 60 seconds, across projects', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 11, 15, 10));
    let root = ROOT;
    let rootDown = false;
    const { env, get } = routing(async (key) => {
      if (key !== PEOPLE_ROOT_KV_KEY) {
        return '1';
      }
      if (rootDown) {
        throw new Error('KV down');
      }
      return root;
    });
    const rootReads = () => get.mock.calls.filter(([key]) => key === PEOPLE_ROOT_KV_KEY).length;

    await peopleFields(env, PROJECT, { sub: SUB });
    await expect(peopleFields(env, PROJECT, { sub: 'bob-id' })).resolves.toMatchObject({
      peopleGeneration: 1,
    });
    await peopleFields(env, 'proj_other', { sub: SUB });
    expect(rootReads()).toBe(1);

    // A failed read is not cached.
    vi.setSystemTime(Date.UTC(2026, 11, 15, 10, 1, 1));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    rootDown = true;
    await expect(peopleFields(env, PROJECT, { sub: SUB })).resolves.toEqual({});
    rootDown = false;
    root = 'people-root-repaired';
    await expect(peopleFields(env, PROJECT, { sub: SUB })).resolves.toEqual({
      actor: await expectedActor(1, 'people-root-repaired'),
      peopleGeneration: 1,
    });
    expect(rootReads()).toBe(3);
  });
});

describe('people area', () => {
  const page = {
    pages: [{ pattern: '/docs/:slug' }, { pattern: '/' }],
    method: 'GET',
    status: 200,
    pathname: '/docs/intro',
    contentClass: CONTENT_CLASS.page,
    pageData: false,
  };

  it('is the declared page route of a page path', () => {
    expect(peopleArea(page)).toBe('/docs/:slug');
    expect(peopleArea({ ...page, pathname: '/' })).toBe('/');
    expect(peopleArea({ ...page, status: 304 })).toBe('/docs/:slug');
  });

  it('is unset when no declared page route matches, so no path text is stored', () => {
    const pages = [{ pattern: '/blog/:slug' }, { pattern: '/:path{.+}' }];
    for (const pathname of ['/alice@example.com/settings', '/docs/intro', '/docs', '/']) {
      expect(peopleArea({ ...page, pages: undefined, pathname }), pathname).toBeUndefined();
      // A broad catch-all names nothing either.
      expect(peopleArea({ ...page, pages, pathname }), pathname).toBeUndefined();
    }
  });

  it('is the first page pattern that matches', () => {
    const pages = [
      { pattern: '/blog/:slug' },
      { pattern: '/blog/:slug', revalidate: 60 },
      { pattern: '/docs/*' },
      { pattern: '/:path{.+}' },
    ];
    expect(peopleArea({ ...page, pages, pathname: '/blog/hello' })).toBe('/blog/:slug');
    // A broad catch-all names nothing, so there is no area.
    expect(peopleArea({ ...page, pages, pathname: '/docs/a/b' })).toBeUndefined();
    expect(peopleArea({ ...page, pages, pathname: '/team/42' })).toBeUndefined();
  });

  it('reads a static page-data file as its page path', () => {
    const data = { ...page, contentClass: CONTENT_CLASS.data };
    expect(peopleArea({ ...data, pathname: '/_void/pages/docs/intro.json' })).toBe('/docs/:slug');
    expect(peopleArea({ ...data, pathname: '/_void/pages/index.json' })).toBe('/');
    expect(
      peopleArea({
        ...data,
        pages: [{ pattern: '/blog/:slug' }],
        pathname: '/_void/pages/blog/hello.json',
      }),
    ).toBe('/blog/:slug');
  });

  it('counts a Void Pages navigation answered with page data', () => {
    expect(peopleArea({ ...page, contentClass: CONTENT_CLASS.data, pageData: true })).toBe(
      '/docs/:slug',
    );
  });

  it('is unset for anything that is not a page', () => {
    expect(peopleArea({ ...page, contentClass: CONTENT_CLASS.asset, pathname: '/app.js' })).toBe(
      undefined,
    );
    expect(peopleArea({ ...page, contentClass: CONTENT_CLASS.api, pathname: '/api/x' })).toBe(
      undefined,
    );
    expect(peopleArea({ ...page, contentClass: CONTENT_CLASS.data })).toBeUndefined();
    expect(peopleArea({ ...page, status: 404 })).toBeUndefined();
    expect(peopleArea({ ...page, status: 500 })).toBeUndefined();
    expect(peopleArea({ ...page, status: 204 })).toBeUndefined();
    expect(peopleArea({ ...page, status: 206 })).toBeUndefined();
    expect(peopleArea({ ...page, status: 302 })).toBeUndefined();
    expect(peopleArea({ ...page, method: 'POST' })).toBeUndefined();
    expect(peopleArea({ ...page, method: 'HEAD' })).toBeUndefined();
  });

  it('is cut to 128 bytes on a character boundary', () => {
    const long = `/${'界'.repeat(100)}`;
    const area = peopleArea({
      ...page,
      pages: [{ pattern: `${long}/:id` }],
      pathname: `${long}/more`,
    });
    expect(new TextEncoder().encode(area).length).toBeLessThanOrEqual(MAX_AREA_BYTES);
    expect(area?.endsWith('…')).toBe(true);
    expect(area).not.toContain('�');
    const pattern = `/${'p'.repeat(200)}/:id`;
    const fromPattern = peopleArea({
      ...page,
      pages: [{ pattern }],
      pathname: `/${'p'.repeat(200)}/1`,
    });
    expect(new TextEncoder().encode(fromPattern).length).toBe(MAX_AREA_BYTES);
  });
});
