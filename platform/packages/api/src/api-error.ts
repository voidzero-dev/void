import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { safeParse } from 'valibot';
import type { GenericSchema, InferOutput } from 'valibot';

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
