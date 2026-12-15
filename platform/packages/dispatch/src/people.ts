import { peopleActor, peopleProjectKey, readPeopleRoot } from '@voidcloud/api/people-actor';
import { projectPeopleKey } from '@voidcloud/api/routing-records';
import type { RoutingEntry } from '@voidcloud/api/routing-records';
import { CONTENT_CLASS } from './content-class.ts';
import type { ContentClass } from './content-class.ts';
import type { Env } from './env.ts';
import { isBroadCatchAll } from './isr.ts';
import { truncateUtf8 } from './metering.ts';
import { isCountedStatus, staticPageDataPath } from './page-view.ts';
import { matchSegmentPattern } from './pattern.ts';

/**
 * People analytics (design doc 0103). For a project with People on, the usage
 * message of a request with a verified Access `sub` carries the person's actor
 * (a one-way code per project and generation), the generation, and for a page
 * the app area. The raw `sub`, the root and the project keys never leave
 * dispatch, and none of these go into Analytics Engine or a log line.
 */

/** How long the usage message waits for the people fields before it goes without them. */
export const PEOPLE_DEADLINE_MS = 1000;
/** Bytes an area may have, like the other labels. */
export const MAX_AREA_BYTES = 128;

// The marker and root reads use the same edge cache TTL, so an "on" or "off"
// reaches every isolate within about a minute.
const CACHE_TTL_MS = 60_000;
const MAX_CACHED = 1024;
// The longest decimal string that is always a safe integer.
const MAX_GENERATION_DIGITS = 15;

export type PeopleInput = Readonly<{ sub: string; area?: string }>;
/** Fields added to the usage message; empty when People is off or any read fails. */
export type PeopleFields = Readonly<{ actor?: string; peopleGeneration?: number; area?: string }>;

const NO_PEOPLE: PeopleFields = {};

// Plain values only: a Promise made by one request must not be awaited by
// another. A key is stored with the root it came from, so a new root makes a
// new key.
const markers = new Map<string, { generation: number | null; expiresAt: number }>();
const projectKeys = new Map<string, { root: string; key: CryptoKey }>();
let cachedRoot: { root: string | null; expiresAt: number } | null = null;

function remember<V>(cache: Map<string, V>, key: string, value: V): void {
  cache.delete(key);
  if (cache.size >= MAX_CACHED) {
    // Map keeps insertion order, so the first key is the oldest entry.
    const oldest = cache.keys().next();
    if (!oldest.done) {
      cache.delete(oldest.value);
    }
  }
  cache.set(key, value);
}

/** The marker value as a generation of 1 or more, or `null` for off or a bad value. */
export function parsePeopleGeneration(value: string | null): number | null {
  if (value === null || value.length === 0 || value.length > MAX_GENERATION_DIGITS) {
    return null;
  }
  if (value[0] === '0') {
    return null;
  }
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 48 || code > 57) {
      return null;
    }
  }
  return Number(value);
}

async function readGeneration(routing: KVNamespace, projectId: string): Promise<number | null> {
  const cached = markers.get(projectId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.generation;
  }
  const generation = parsePeopleGeneration(
    await routing.get(projectPeopleKey(projectId), { cacheTtl: 60 }),
  );
  // A late answer is still cached for later requests; a failed read is not.
  remember(markers, projectId, { generation, expiresAt: Date.now() + CACHE_TTL_MS });
  return generation;
}

/** The root, cached like the marker, so a counted request makes no KV read after the first. */
async function readRoot(routing: KVNamespace): Promise<string | null> {
  if (cachedRoot && cachedRoot.expiresAt > Date.now()) {
    return cachedRoot.root;
  }
  const root = await readPeopleRoot(routing);
  cachedRoot = { root, expiresAt: Date.now() + CACHE_TTL_MS };
  return root;
}

async function projectKey(root: string, projectId: string, generation: number): Promise<CryptoKey> {
  const id = `${projectId}:${generation}`;
  const cached = projectKeys.get(id);
  if (cached && cached.root === root) {
    return cached.key;
  }
  const key = await peopleProjectKey(root, projectId, generation);
  remember(projectKeys, id, { root, key });
  return key;
}

async function buildFields(
  routing: KVNamespace,
  projectId: string,
  input: PeopleInput,
): Promise<PeopleFields> {
  const generation = await readGeneration(routing, projectId);
  if (generation === null) {
    return NO_PEOPLE;
  }
  // No root yet: the API has not turned People on anywhere.
  const root = await readRoot(routing);
  if (!root) {
    return NO_PEOPLE;
  }
  const actor = await peopleActor(await projectKey(root, projectId, generation), input.sub);
  return input.area === undefined
    ? { actor, peopleGeneration: generation }
    : { actor, peopleGeneration: generation, area: input.area };
}

/**
 * The people fields for one usage message. Never rejects and settles within
 * {@link PEOPLE_DEADLINE_MS}: a failed or slow marker or root read, or a
 * missing root, gives `{}`, so billing never waits longer or fails because of
 * People. Logs name the project only.
 */
export function peopleFields(
  env: Pick<Env, 'ROUTING'>,
  projectId: string,
  input: PeopleInput,
): Promise<PeopleFields> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const settle = (fields: PeopleFields) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
      }
      resolve(fields);
    };
    timer = setTimeout(() => {
      console.warn(`[people] read timed out project="${projectId}"; sent without people`);
      settle(NO_PEOPLE);
    }, PEOPLE_DEADLINE_MS);
    buildFields(env.ROUTING, projectId, input).then(settle, () => {
      // Never the error: keep any value out of the log.
      console.error(`[people] read failed project="${projectId}"; sent without people`);
      settle(NO_PEOPLE);
    });
  });
}

/**
 * The app area of a page request, or `undefined` for anything else. A page is a
 * GET with a page-view status whose answer is HTML, page data for a Void Pages
 * navigation, or a static page-data file (read as its page path). The area is
 * the first `routing.pages` pattern that matches, unless that pattern is a broad
 * catch-all; else the first path segment (`/docs/intro` is `/docs`). At most
 * {@link MAX_AREA_BYTES} bytes.
 */
export function peopleArea(
  input: Readonly<{
    pages: RoutingEntry['pages'];
    method: string;
    status: number;
    pathname: string;
    contentClass: ContentClass;
    pageData: boolean;
  }>,
): string | undefined {
  if (input.method !== 'GET' || !isCountedStatus(input.status)) {
    return undefined;
  }
  const pageDataPath = staticPageDataPath(input.pathname);
  if (pageDataPath === null && !input.pageData && input.contentClass !== CONTENT_CLASS.page) {
    return undefined;
  }
  const path = pageDataPath ?? input.pathname;
  try {
    return truncateUtf8(pagePattern(input.pages, path) ?? firstSegment(path), MAX_AREA_BYTES);
  } catch {
    // A pattern that does not compile gives no area; the request still counts.
    return undefined;
  }
}

/** The first page pattern that matches `path`, as page caching picks it; `null` for a catch-all. */
function pagePattern(pages: RoutingEntry['pages'], path: string): string | null {
  for (const page of pages ?? []) {
    if (matchSegmentPattern(page.pattern, path)) {
      return isBroadCatchAll(page.pattern) ? null : page.pattern;
    }
  }
  return null;
}

/** `/docs/intro` and `/docs/` give `/docs`; `/` gives `/`. */
function firstSegment(path: string): string {
  const end = path.indexOf('/', 1);
  return end === -1 ? path : path.slice(0, end);
}

/** Test hook: forget every cached marker, root and key. */
export function clearPeopleCache(): void {
  markers.clear();
  projectKeys.clear();
  cachedRoot = null;
}
