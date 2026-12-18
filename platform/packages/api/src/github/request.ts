import { retry } from '@void/deploy-core/async';

/**
 * GitHub REST API requests with the retry, logging and failure shape shared
 * by the check-run, branch-freshness and webhook-delivery calls.
 */

export const GITHUB_API_BASE = 'https://api.github.com';
export const GITHUB_API_VERSION = '2026-03-10';

/** Why a GitHub call failed, as logged under `area: 'github'`. */
export type GitHubFailureReason =
  | 'token-mint-failed'
  | 'jwt-error'
  | 'network-error'
  | 'http-4xx'
  | 'http-5xx'
  | 'text-rejected-retry'
  | 'exhausted';

/** Logs one failure of a GitHub call. `fields` add to the call's identity fields. */
export type GitHubFailureLog = (
  reason: GitHubFailureReason,
  fields: Record<string, unknown>,
) => void;

/** A GitHub request sent by {@link requestGitHub}. */
export type GitHubRequest = Readonly<{
  url: string;
  method?: 'POST' | 'PATCH';
  /** A JSON body. */
  body?: string;
  /** The bearer token for each attempt: an installation token or an App JWT. */
  token: () => Promise<string>;
  log?: GitHubFailureLog;
  /**
   * Send the request at most once, for a POST that is not idempotent: a 5xx
   * or network error may have created the resource. Only the token is retried.
   */
  once?: boolean;
}>;

// Up to 2 extra attempts with a short fixed delay.
const GITHUB_RETRY_DELAYS_MS = [250, 250];

/** An attempt that failed and was logged. Thrown only inside {@link requestGitHub}. */
class GitHubAttemptFailed extends Error {
  constructor(readonly retryable: boolean) {
    super('GitHub request attempt failed');
  }
}

export function describeError(err: unknown) {
  if (err instanceof Error) {
    return { name: err.name, message: err.message };
  }
  return { message: String(err) };
}

/**
 * A log that writes the shared `area: 'github'` warn shape. `label` starts the
 * message and defaults to `phase`.
 */
export function githubFailureLog(
  phase: string,
  identity: Record<string, unknown>,
  label = phase,
): GitHubFailureLog {
  return (reason, fields) => {
    const msg = `${label} failed: ${reason}`;
    try {
      console.warn(
        JSON.stringify({
          ts: Date.now(),
          lvl: 'warn',
          area: 'github',
          phase,
          reason,
          msg,
          ...identity,
          ...fields,
        }),
      );
    } catch {
      console.warn(msg);
    }
  };
}

/** Logs a definitive non-ok response and returns null. */
export async function logGitHubRejection(
  log: GitHubFailureLog,
  response: Response,
  attempt: number,
  reason: GitHubFailureReason = 'http-4xx',
): Promise<null> {
  const body = (await response.text().catch(() => '<unreadable>')).slice(0, 500);
  log(reason, { attempt, status: response.status, statusText: response.statusText, body });
  return null;
}

/**
 * Sends a GitHub API request and hands the first response below 500 to
 * `handle`: a 2xx or a definitive 4xx. A failed token mint, a network error, a
 * 5xx or an error thrown by `handle` is transient and retried twice, 250 ms
 * apart. Every failure is logged with its attempt. Resolves with what `handle`
 * returns, or null once the attempts run out (logged as `exhausted`). Never
 * throws.
 */
export async function requestGitHub<T>(
  request: GitHubRequest,
  handle: (response: Response, attempt: number) => Promise<T> | T,
): Promise<T | null> {
  const log = request.log ?? (() => {});
  try {
    return await retry(
      async (attempt) => {
        let token: string;
        try {
          token = await request.token();
        } catch (err) {
          log('token-mint-failed', { attempt, err: describeError(err) });
          throw new GitHubAttemptFailed(true);
        }
        try {
          const response = await fetch(request.url, {
            ...(request.method ? { method: request.method } : {}),
            headers: {
              Accept: 'application/vnd.github+json',
              Authorization: `Bearer ${token}`,
              'User-Agent': 'void-api',
              'X-GitHub-Api-Version': GITHUB_API_VERSION,
              ...(request.body ? { 'Content-Type': 'application/json' } : {}),
            },
            ...(request.body ? { body: request.body } : {}),
          });
          if (response.status < 500) {
            return await handle(response, attempt);
          }
          await logGitHubRejection(log, response, attempt, 'http-5xx');
        } catch (err) {
          log('network-error', { attempt, err: describeError(err) });
        }
        throw new GitHubAttemptFailed(!request.once);
      },
      {
        delays: GITHUB_RETRY_DELAYS_MS,
        retryOn: (error) => error instanceof GitHubAttemptFailed && error.retryable,
      },
    );
  } catch (error) {
    if (error instanceof GitHubAttemptFailed && error.retryable) {
      log('exhausted', { attempts: GITHUB_RETRY_DELAYS_MS.length + 1 });
    }
    return null;
  }
}
