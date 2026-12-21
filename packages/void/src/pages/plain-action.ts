/// <reference lib="dom" />

import { isPageActionResult, PAGE_ACTION_RESULT_HEADER, PAGES_PROTOCOL_VERSION } from '@void/edge';
import { parse } from 'devalue';
import { isPlainObject } from '../shared/plain-object.ts';
import { pageActionTargetId, PRESERVED_QUERY_HEADER, withPageQuery } from './action-key.ts';
import {
  createActionErrorFromResponse,
  isCallSiteActionError,
  VoidActionError,
} from './action-result.ts';
import type { ActionResult } from './action-result.ts';
import { hasFiles, objectToFormData } from './navigation-engine.ts';
import type { PageData } from './navigation-engine.ts';
import { fetchPages } from './redirect.ts';
import type { PagesFetchOptions } from './redirect.ts';
import { decodePageData } from './serialize.ts';

/**
 * Sends a page action as a plain request, outside the router. Calls do not abort each other,
 * and the URL, history, scroll position and rendered page stay as they are. The reply is
 * read like the router reads it, so a `reload: false` action gives its `result` and
 * validation errors come back as an error. A page, a redirect or a stream the action
 * answers with is dropped: the caller asked not to navigate.
 */
export async function submitPlainAction<TResult = unknown>(
  url: string,
  options: { method: string; data?: unknown },
): Promise<ActionResult<PageData | undefined, TResult>> {
  const page = withPageQuery(url, window.location);
  const target = new URL(page.url, window.location.origin);
  const headers: PagesFetchOptions['headers'] = {
    'X-VoidPages': 'true',
    'X-VoidPages-Version': PAGES_PROTOCOL_VERSION,
    Accept: 'application/json',
    [PAGE_ACTION_RESULT_HEADER]: pageActionTargetId(target),
  };
  if (page.preserved) {
    headers[PRESERVED_QUERY_HEADER] = page.preserved;
  }
  const init: PagesFetchOptions = { method: options.method, headers };
  if (options.data) {
    if (hasFiles(options.data)) {
      init.body = objectToFormData(options.data as Record<string, unknown>);
    } else {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.data);
    }
  }

  try {
    const { response, redirectedTo } = await fetchPages(page.url, init, false);
    if (redirectedTo) {
      void response.body?.cancel();
      return { ok: true, pageData: undefined };
    }
    if (!response.ok) {
      throw await createActionErrorFromResponse(response, page.url);
    }
    if (
      isPageActionResult(response.headers) &&
      response.headers.get(PAGE_ACTION_RESULT_HEADER) === headers[PAGE_ACTION_RESULT_HEADER]
    ) {
      const payload: unknown = parse(await response.text());
      if (!isPlainObject(payload) || !Object.hasOwn(payload, 'result')) {
        throw new Error('pages: Invalid action result payload.');
      }
      return { ok: true, pageData: undefined, result: payload.result as TResult };
    }
    if (response.headers.get('content-type')?.includes('application/json')) {
      const pageData = decodePageData<Partial<PageData> | null>(await response.json());
      if (pageData?.errors) {
        return {
          ok: false,
          error: new VoidActionError({
            body: { errors: pageData.errors },
            status: 422,
            statusText: 'Unprocessable Content',
            url: page.url,
          }),
        };
      }
    } else {
      void response.body?.cancel();
    }
    return { ok: true, pageData: undefined };
  } catch (error) {
    if (isCallSiteActionError(error)) {
      return { ok: false, error };
    }
    throw error;
  }
}
