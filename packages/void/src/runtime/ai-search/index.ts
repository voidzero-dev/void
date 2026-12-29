import { mapPool, retry, sleep } from '@void/deploy-core/async';

/** The most items one `deleteSearchItems()` call deletes. Each takes a Worker subrequest. */
const MAX_DELETES_PER_CALL = 500;
/** Cloudflare takes about two seconds to delete an item. */
const DELETES_AT_ONCE = 10;
/** Waits after Cloudflare limits the rate, which it does at about nine changes a second. */
const RATE_LIMIT_DELAYS_MS = [1000, 2000, 4000, 8000];
/** The most items Cloudflare lists at once. */
const LIST_PAGE_SIZE = 50;
/** Pages one pass reads at most: 5,000 items. */
const MAX_LIST_PAGES = 100;
/** Passes one call makes at most before it says that more may be left. */
const MAX_LIST_PASSES = 5;
const INCOMPLETE_PASS_DELAY_MS = 1000;

/** A new instance answers `ai_search_not_found` from some locations for a moment. */
const NEW_INSTANCE_ANSWERS = 3;
const NEW_INSTANCE_POLL_MS = 300;
const NEW_INSTANCE_POLLS = 100;

/** Instances this isolate has opened, per namespace binding, so later calls skip the check. */
const openedInstances = new WeakMap<AiSearchNamespace, Set<string>>();

function isMissingInstance(error: unknown): boolean {
  return String(error).includes('ai_search_not_found');
}

/** Waits until a just-created instance answers several times in a row. */
async function waitForNewInstance(instance: AiSearchInstance): Promise<void> {
  let answers = 0;
  for (let polls = 1; answers < NEW_INSTANCE_ANSWERS; polls++) {
    try {
      await instance.info();
      answers += 1;
    } catch (error) {
      if (!isMissingInstance(error) || polls >= NEW_INSTANCE_POLLS) {
        throw error;
      }
      answers = 0;
    }
    await sleep(NEW_INSTANCE_POLL_MS);
  }
}

/**
 * Get an AI Search instance, creating it with this configuration the first time it's used.
 * An existing instance keeps its own configuration: change it with `instance.update()`.
 * The first use takes several seconds, while Cloudflare creates the instance.
 *
 * Cloudflare turns on a cache that reuses the results of similar searches, and doesn't document
 * whether it separates searches with different filters. It's off here unless you set `cache: true`.
 */
export async function openSearchInstance(
  search: AiSearchNamespace,
  config: AiSearchConfig,
): Promise<AiSearchInstance> {
  let opened = openedInstances.get(search);
  if (!opened) {
    openedInstances.set(search, (opened = new Set()));
  }
  const instance = search.get(config.id);
  if (opened.has(config.id)) {
    return instance;
  }
  try {
    await instance.info();
  } catch (error) {
    if (!isMissingInstance(error)) {
      throw error;
    }
    try {
      await search.create({ cache: false, ...config });
    } catch (createError) {
      // Another request created it meanwhile.
      if (!String(createError).includes('ai_search_with_this_name_already_exist')) {
        throw createError;
      }
    }
    await waitForNewInstance(instance);
  }
  opened.add(config.id);
  return instance;
}

function whileRateLimited<T>(call: () => Promise<T>): Promise<T> {
  return retry(call, {
    delays: RATE_LIMIT_DELAYS_MS,
    retryOn: (error) => /rate.?limited|overloaded/i.test(String(error)),
  });
}

type SearchItemPass = Readonly<{
  /** Items whose names start with the prefix. */
  ids: ReadonlyArray<string>;
  /** Whether the pass saw as many different items as Cloudflare counted. */
  complete: boolean;
}>;

/**
 * Lists the items whose names contain `prefix`, which is how Cloudflare searches names. It
 * reorders the list while items finish indexing, so one can move to a page already read. Its count
 * follows the search, so a pass that saw fewer different items than the count missed one.
 */
async function listItemsByPrefix(
  instance: AiSearchInstance,
  prefix: string,
): Promise<SearchItemPass> {
  const seen = new Set<string>();
  const ids: Array<string> = [];
  let counted = 0;
  for (let page = 1; page <= MAX_LIST_PAGES; page++) {
    const { result, result_info: info } = await whileRateLimited(() =>
      instance.items.list({ page, per_page: LIST_PAGE_SIZE, search: prefix }),
    );
    counted = Math.max(counted, info?.total_count ?? 0);
    for (const { id, key } of result) {
      if (!seen.has(id)) {
        seen.add(id);
        // Cloudflare matches anywhere in a name and ignores case.
        if (key.startsWith(prefix)) {
          ids.push(id);
        }
      }
    }
    if (ids.length >= MAX_DELETES_PER_CALL || result.length < LIST_PAGE_SIZE) {
      return { ids, complete: seen.size >= counted };
    }
  }
  // Every page was full, so only the count can show that the list ends here.
  const complete = counted > 0 && seen.size >= counted;
  if (ids.length === 0 && !complete) {
    throw new Error(
      `deleteSearchItems(): more than ${(MAX_LIST_PAGES * LIST_PAGE_SIZE).toLocaleString('en')} item names contain "${prefix}", and none of the first ones start with it. Use a longer prefix, such as one that starts with a word no other name has.`,
    );
  }
  return { ids, complete };
}

/**
 * Delete the items whose names start with `prefix`, such as every message of one thread.
 * Cloudflare deletes items one at a time, so a call deletes about 500 at most and returns
 * `done: false` when more may be left. Call it again until it returns `done: true`.
 *
 * Stop adding items with the prefix first: one added during the call can be missed.
 */
export async function deleteSearchItems(
  instance: AiSearchInstance,
  { prefix }: { prefix: string },
): Promise<{ deleted: number; done: boolean }> {
  if (!prefix) {
    throw new Error(
      'deleteSearchItems() needs a prefix. To delete every item, delete the instance instead.',
    );
  }
  const deleted = new Set<string>();
  for (let pass = 0; pass < MAX_LIST_PASSES && deleted.size < MAX_DELETES_PER_CALL; pass++) {
    const { ids, complete } = await listItemsByPrefix(instance, prefix);
    if (ids.length === 0 && complete) {
      return { deleted: deleted.size, done: true };
    }
    // Cloudflare lists an item for some seconds after its delete.
    const batch = ids
      .filter((id) => !deleted.has(id))
      .slice(0, MAX_DELETES_PER_CALL - deleted.size);
    if (batch.length === 0) {
      await sleep(INCOMPLETE_PASS_DELAY_MS);
      continue;
    }
    await mapPool(
      batch,
      async (id) => {
        try {
          await whileRateLimited(() => instance.items.delete(id));
        } catch (error) {
          // Deleted by another call since it was listed.
          if (!String(error).includes('item_not_found')) {
            throw error;
          }
        }
        deleted.add(id);
      },
      { concurrency: DELETES_AT_ONCE },
    );
  }
  return { deleted: deleted.size, done: false };
}
