import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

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
