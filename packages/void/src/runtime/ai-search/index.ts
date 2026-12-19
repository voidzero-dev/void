import { sleep } from '@void/deploy-core/async';

/** The most items one `deleteSearchItems()` call deletes. Each takes a Worker subrequest. */
const MAX_DELETES_PER_CALL = 500;
/** The most items Cloudflare lists at once. */
const LIST_PAGE_SIZE = 50;

/** A new instance answers `ai_search_not_found` from some locations for a moment. */
const NEW_INSTANCE_ANSWERS = 3;
const NEW_INSTANCE_POLL_MS = 300;
const NEW_INSTANCE_DEADLINE_MS = 30_000;

/** Instances this isolate has opened, per namespace binding, so later calls skip the check. */
const openedInstances = new WeakMap<AiSearchNamespace, Set<string>>();

function isMissingInstance(error: unknown): boolean {
  return String(error).includes('ai_search_not_found');
}

/** Waits until a just-created instance answers several times in a row. */
async function waitForNewInstance(instance: AiSearchInstance): Promise<void> {
  const deadline = Date.now() + NEW_INSTANCE_DEADLINE_MS;
  for (let answers = 0; answers < NEW_INSTANCE_ANSWERS;) {
    try {
      await instance.info();
      answers += 1;
    } catch (error) {
      if (!isMissingInstance(error) || Date.now() > deadline) {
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

/**
 * Delete the items whose names start with `prefix`, such as every message of one thread.
 * Cloudflare deletes items one at a time, so a call deletes at most 500 and returns
 * `done: false` when more may be left. Call it again until it returns `done: true`.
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
  const ids: Array<string> = [];
  let done = false;
  for (let page = 1; ids.length < MAX_DELETES_PER_CALL && !done; page++) {
    const { result } = await instance.items.list({
      page,
      per_page: LIST_PAGE_SIZE,
      search: prefix,
      // Pages stay stable while nothing is deleted, so collect first.
      sort_by: 'modified_at',
    });
    // Cloudflare matches the text anywhere in a name and ignores case.
    for (const item of result) {
      if (item.key.startsWith(prefix)) {
        ids.push(item.id);
      }
    }
    done = result.length < LIST_PAGE_SIZE;
  }
  for (const id of ids) {
    try {
      await instance.items.delete(id);
    } catch (error) {
      // Deleted by another call since it was listed.
      if (!String(error).includes('item_not_found')) {
        throw error;
      }
    }
  }
  return { deleted: ids.length, done };
}
