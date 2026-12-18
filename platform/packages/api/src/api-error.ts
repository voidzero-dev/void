import { PlatformHeader } from '@void/edge/platform-headers';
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

type ApiErrorCodeSeparator = ' ' | '-' | '.' | ',' | ':' | ';' | '/' | "'" | '"' | '(' | ')';

/**
 * Accepts `Code` only when it is a literal (or a union of literals) in lowercase
 * snake_case, so a plain `string` or a sentence fails to type-check at the call.
 */
export type ApiErrorCode<Code extends string> = string extends Code
  ? never
  : Code extends Lowercase<Code>
    ? Code extends `${string}${ApiErrorCodeSeparator}${string}` | '' | `_${string}` | `${string}_`
      ? never
      : Code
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

/** The last void CLI release that reads error prose instead of codes. */
const LAST_PROSE_CLI_VERSION = '1.18.0';

/**
 * The prose that void 1.18.0 and older read to decide what to do next: sign in again, wait for
 * a busy platform, or show a provider notice. Delete this with the CLI's legacy table once
 * `MIN_CLI_VERSION` is past 1.18.0.
 */
const PROSE_CLI_ERRORS: ReadonlyMap<string, string> = new Map([
  ['analytics_unavailable', 'analytics unavailable'],
  ['invalid_connect_grant', 'invalid connect grant'],
  ['invalid_token', 'invalid or expired token'],
  ['platform_busy', 'platform busy'],
  ['provider_notice_not_accepted', 'provider notice not accepted'],
]);

const ProseCliErrorBody = looseObject({ error: string() });

/**
 * Answers a CLI that sends `X-Void-CLI-Version` 1.18.0 or older with the prose it branches on,
 * so it still signs in again, waits out a busy platform and shows provider notices.
 */
export const proseCliErrors: MiddlewareHandler = async (context, next) => {
  await next();
  const cliVersion = context.req.header(PlatformHeader.CliVersion.name);
  if (
    context.res.status < 400 ||
    cliVersion === undefined ||
    (compareVersions(cliVersion, LAST_PROSE_CLI_VERSION) ?? 1) > 0
  ) {
    return;
  }
  const body = safeParse(
    ProseCliErrorBody,
    await context.res
      .clone()
      .json()
      .catch(() => undefined),
  );
  const proseError = body.success && PROSE_CLI_ERRORS.get(body.output.error);
  if (!proseError) {
    return;
  }
  const headers = new Headers(context.res.headers);
  headers.delete('content-length');
  context.res = new Response(JSON.stringify({ ...body.output, error: proseError }), {
    status: context.res.status,
    headers,
  });
};
