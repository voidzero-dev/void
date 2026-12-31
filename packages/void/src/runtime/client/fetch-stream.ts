import { ofetch } from 'ofetch';
import { asUsageLimit, limitFromResponse } from '../limits/index.ts';
import { interpolateRouteParams } from '../routing/route-url.ts';
import { FetchError } from './fetch-error.ts';
export { FetchError as StreamError };

import type { RouteMap } from 'void/routes';
import type { BodyOption, MethodsOf, ParamsOption, QueryOption } from './fetch.ts';
type InputOf<P extends keyof RouteMap, M extends MethodsOf<P>> = RouteMap[P][M] extends {
  input: infer I;
}
  ? I
  : Record<never, never>;

type StreamOptions<P extends keyof RouteMap, M extends MethodsOf<P>> = BodyOption<InputOf<P, M>> &
  QueryOption<InputOf<P, M>> &
  ParamsOption<InputOf<P, M>> & {
    method?: M | undefined;
    headers?: HeadersInit | undefined;
    signal?: AbortSignal | undefined;
    baseURL?: string | undefined;
  };

/**
 * Consume an SSE endpoint as an async generator of text chunks.
 *
 * Parses Workers AI SSE format (`data: {"response":"chunk"}` + `data: [DONE]`)
 * and plain text SSE (`data: some text`).
 *
 * ```ts
 * import { fetchStream } from "void/client";
 *
 * for await (const chunk of fetchStream("/api/ai/chat", {
 *   method: "POST",
 *   body: { messages: [{ role: "user", content: "Hello" }] },
 * })) {
 *   output += chunk;
 * }
 * ```
 *
 * @yields {string} Text chunks from SSE data frames.
 */
export async function* fetchStream<
  P extends keyof RouteMap & string,
  M extends MethodsOf<P> = 'POST' extends MethodsOf<P> ? 'POST' : MethodsOf<P>,
>(path: P, options?: StreamOptions<P, M>): AsyncGenerator<string, void, undefined> {
  const url = interpolateRouteParams(path, options?.params as Record<string, string> | undefined);

  const response = await ofetch
    .raw(url, {
      method: options?.method ?? 'POST',
      body: options?.body as never,
      query: options?.query as never,
      headers: options?.headers,
      signal: options?.signal,
      baseURL: options?.baseURL,
      responseType: 'stream',
    })
    .catch(async (error: unknown) => {
      const response =
        error && typeof error === 'object' && 'response' in error ? error.response : null;
      if (response instanceof Response) {
        throw (await limitFromResponse(response, 'ai')) ?? error;
      }
      throw error;
    });

  const body = response._data as ReadableStream<Uint8Array> | null;
  if (!body) {
    return;
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let afterCR = false;
  let event = '';
  const terminal = (data: string) => {
    if (event !== 'void:error' && event !== 'void:limit') {
      return;
    }
    let message = 'Generation was interrupted.';
    let limit = null;
    try {
      const body = JSON.parse(data) as { message?: unknown; error?: unknown };
      if (event === 'void:limit') {
        limit = asUsageLimit(body);
      }
      if (typeof body.message === 'string') {
        message = body.message;
      }
    } catch {
      /* Use the default interruption message for malformed events. */
    }
    throw limit ?? new FetchError(message);
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      const text = decoder.decode(value, { stream: true });
      if (!text) {
        continue;
      }
      // SSE accepts CR, LF and CRLF, including a CRLF split across reads.
      buffer += afterCR && text.startsWith('\n') ? text.slice(1) : text;
      afterCR = text.endsWith('\r');
      const lines = buffer.split(/\r\n?|\n/);
      buffer = lines.pop() ?? ''; // Keep incomplete last line

      for (const line of lines) {
        // Spaces at the end belong to the data.
        const trimmed = line.trimStart();
        if (trimmed.startsWith('event:')) {
          event = trimmed.slice(6).trim();
          continue;
        }
        if (!trimmed) {
          event = '';
          continue;
        }
        if (trimmed.startsWith(':')) {
          continue;
        }

        const data = dataValue(trimmed);
        if (data !== undefined) {
          terminal(data);
          if (data.trimEnd() === '[DONE]') {
            return;
          }
          const chunk = chunkText(data);
          if (chunk !== undefined) {
            yield chunk;
          }
        }
      }
    }

    // The stream may end without a trailing newline.
    const trimmed = buffer.trimStart();
    const data = dataValue(trimmed);
    if (data !== undefined) {
      terminal(data);
      const chunk = data.trimEnd() === '[DONE]' ? undefined : chunkText(data);
      if (chunk !== undefined) {
        yield chunk;
      }
    }
  } finally {
    // Ending before the body is exhausted (`[DONE]`, an error event or a consumer `break`)
    // must close the request, or the server keeps generating. Start the cancel without
    // waiting for it: a body shared with an unread `Response.clone()` only settles once
    // that branch is cancelled too. A cancel failure is cleanup, never the caller's error.
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** The value of an SSE `data:` line, without the one optional space the spec allows after the colon. */
function dataValue(line: string): string | undefined {
  if (!line.startsWith('data:')) {
    return undefined;
  }
  const value = line.slice(5);
  return value.startsWith(' ') ? value.slice(1) : value;
}

/** Workers AI frames carry text in `response`; other JSON with that key (e.g. usage metadata) is skipped. */
function chunkText(data: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(data);
    if (parsed && typeof parsed === 'object' && 'response' in parsed) {
      return typeof parsed.response === 'string' ? parsed.response : undefined;
    }
  } catch {
    // Not JSON: plain text frame.
  }
  return data;
}
