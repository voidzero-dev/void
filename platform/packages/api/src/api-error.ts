import { PlatformHeader } from '@void/edge/platform-headers';
import {
  FIRST_CODED_ERROR_VERSION,
  LEGACY_PLATFORM_ERROR_SENTENCES,
} from '@void/platform/legacy-errors';
import type { Context, MiddlewareHandler } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { looseObject, safeParse, string } from 'valibot';
import type { GenericSchema, InferOutput } from 'valibot';
import { compareVersions } from './middleware/cli-version.ts';

/**
 * Every platform API error body. `error` is a stable snake_case code that clients
 * branch on; `message` is text for people and may change between releases.
 * Responses may add fields a client acts on, such as `deployment` or `missing`.
 */
export type ApiErrorBody = Readonly<{ error: string; message: string }>;

type ApiErrorCodeLetter =
  | 'a'
  | 'b'
  | 'c'
  | 'd'
  | 'e'
  | 'f'
  | 'g'
  | 'h'
  | 'i'
  | 'j'
  | 'k'
  | 'l'
  | 'm'
  | 'n'
  | 'o'
  | 'p'
  | 'q'
  | 'r'
  | 's'
  | 't'
  | 'u'
  | 'v'
  | 'w'
  | 'x'
  | 'y'
  | 'z';
type ApiErrorCodeCharacter =
  | ApiErrorCodeLetter
  | '0'
  | '1'
  | '2'
  | '3'
  | '4'
  | '5'
  | '6'
  | '7'
  | '8'
  | '9'
  | '_';

/** Whether every character of `Text` is a lowercase letter, digit or underscore. */
type IsApiErrorCodeText<Text extends string> = Text extends ''
  ? true
  : Text extends `${ApiErrorCodeCharacter}${infer Rest}`
    ? IsApiErrorCodeText<Rest>
    : false;

/**
 * Accepts `Code` only when it is a literal (or a union of literals) in snake_case: lowercase
 * words of letters and digits, starting with a letter, joined by single underscores. A plain
 * `string` or a sentence fails to type-check at the call.
 */
export type ApiErrorCode<Code extends string> = string extends Code
  ? never
  : Code extends `${ApiErrorCodeLetter}${string}`
    ? Code extends `${string}_` | `${string}__${string}`
      ? never
      : IsApiErrorCodeText<Code> extends true
        ? Code
        : never
    : never;

/** Answers with `{ error: code, message }` and any extra fields the client reads. */
export function apiError<
  ErrorContext extends Context,
  const Code extends string,
  Status extends ContentfulStatusCode,
  const Extra extends Record<string, unknown> = Record<never, never>,
>(
  context: ErrorContext,
  status: Status,
  code: Code & ApiErrorCode<Code>,
  message: string,
  extra?: Extra,
) {
  return context.json({ ...extra, error: code, message }, status);
}

/**
 * A lowercase failure phrase, such as a validator's `missing manifest`, as a message: capitalized
 * and ending in a period. A leading identifier such as a hostname or `workerFiles` keeps its case.
 */
export function apiErrorSentence(text: string): string {
  const firstWord = /^[^\s,:;]*/.exec(text)?.[0] ?? '';
  const sentence = /^[a-z]+$/.test(firstWord) ? text.charAt(0).toUpperCase() + text.slice(1) : text;
  return /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;
}

/** A JSON request body that matched its schema, or the error response to answer with instead. */
export type ApiRequestBody<Output> =
  | Readonly<{ success: true; output: Output }>
  | Readonly<{ success: false; response: Response }>;

/**
 * Reads the request's JSON body and parses it against `schema`. A body that is missing, not
 * JSON or doesn't match answers 400 with `code` and `message`.
 */
export async function parseApiRequestBody<Schema extends GenericSchema, const Code extends string>(
  context: Context,
  schema: Schema,
  code: Code & ApiErrorCode<Code>,
  message: string,
): Promise<ApiRequestBody<InferOutput<Schema>>> {
  const body: unknown = await context.req.json().catch(() => undefined);
  const result = safeParse(schema, body);
  return result.success
    ? { success: true, output: result.output }
    : { success: false, response: apiError<Context, Code, 400>(context, 400, code, message) };
}

/** Each legacy code, as the sentence a CLI older than 1.19.0 branches on. */
const LEGACY_SENTENCE_BY_CODE: ReadonlyMap<string, string> = new Map(
  Object.entries(LEGACY_PLATFORM_ERROR_SENTENCES).map(([sentence, code]) => [code, sentence]),
);

const LegacyErrorBody = looseObject({ error: string() });

// Void 1.18 omits its version on discovery and operator requests. Only these
// two 503s need the old spelling for `platform status` and `logs --follow`.
function unversionedErrorCode(context: Context): string | undefined {
  if (context.res.status !== 503 || context.req.method !== 'GET') {
    return;
  }
  if (context.req.path === '/.well-known/void-platform') {
    return 'platform_disabled';
  }
  if (/^\/operator\/v1\/deployments\/[^/]+\/logs$/.test(context.req.path)) {
    return 'platform_busy';
  }
}

/**
 * Answers a CLI older than 1.19.0, which says its version in `X-Void-CLI-Version`, with the
 * sentences it branches on: it still signs in again on an expired token, waits out a busy
 * platform, shows provider notices and reads GitHub and Zero Trust refusals.
 */
export const legacyCliErrors: MiddlewareHandler = async (context, next) => {
  await next();
  if (context.res.status < 400) {
    return;
  }
  const cliVersion = context.req.header(PlatformHeader.CliVersion.name);
  let onlyCode: string | undefined;
  if (cliVersion === undefined) {
    onlyCode = unversionedErrorCode(context);
    if (!onlyCode) {
      return;
    }
  } else if ((compareVersions(cliVersion, FIRST_CODED_ERROR_VERSION) ?? 0) >= 0) {
    return;
  }
  const body = safeParse(
    LegacyErrorBody,
    await context.res
      .clone()
      .json()
      .catch(() => undefined),
  );
  if (!body.success || (onlyCode && body.output.error !== onlyCode)) {
    return;
  }
  const sentence = LEGACY_SENTENCE_BY_CODE.get(body.output.error);
  if (!sentence) {
    return;
  }
  context.res = new Response(JSON.stringify({ ...body.output, error: sentence }), {
    status: context.res.status,
    headers: context.res.headers,
  });
};
