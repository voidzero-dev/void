import { apiPath, CloudflareApiError, isCloudflareNotFound } from '@void/deploy-cloudflare/api';
import { platformCloudflareApi } from './cloudflare-client.ts';
import type { RotationBudget } from './proxy-token-rotation.ts';

/**
 * Cloudflare calls a proxy token rotation makes against tenant Workers: read a
 * script's bindings, and replace its `__VOID_PROXY_TOKEN` through a settings
 * PATCH that inherits every other binding (no code upload).
 *
 * Every call is counted against the run's budget and never retried or slept
 * on here; the rotation decides what to do with a rate limit or an error.
 */

const PROXY_TOKEN_BINDING = '__VOID_PROXY_TOKEN';
const REQUEST_TIMEOUT_MS = 60_000;
/**
 * A call needs at least this much of the run's time left. Starting one closer
 * to the deadline would cut a settings PATCH off with its outcome unknown.
 */
const MIN_REQUEST_MS = 5000;
const DEFAULT_RETRY_AFTER_SECONDS = 60;

export class CloudflareRateLimitError extends Error {
  readonly retryAfterSeconds: number;
  constructor(retryAfterSeconds: number) {
    super(`Cloudflare API rate limited; retry after ${retryAfterSeconds} seconds`);
    this.name = 'CloudflareRateLimitError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Thrown before a call when the run has no Cloudflare calls or time left. */
export class RotationBudgetExhaustedError extends Error {
  constructor() {
    super('proxy token rotation budget exhausted');
    this.name = 'RotationBudgetExhaustedError';
  }
}

export type ScriptBinding = Readonly<{ name: string; type: string; text?: string }>;

/**
 * Settings PATCH bindings that keep every binding as it is (`inherit`, in the
 * original order) and set the proxy token. A binding left out of the list
 * would be removed, so every name is listed.
 */
export function buildProxyTokenBindingsPatch(
  existing: ReadonlyArray<ScriptBinding>,
  token: string,
): ReadonlyArray<Record<string, string>> {
  if (!existing.some((binding) => binding.name === PROXY_TOKEN_BINDING)) {
    throw new Error(`script has no ${PROXY_TOKEN_BINDING} binding`);
  }
  return existing.map((binding): Record<string, string> =>
    binding.name === PROXY_TOKEN_BINDING
      ? { type: 'plain_text', name: PROXY_TOKEN_BINDING, text: token }
      : { type: 'inherit', name: binding.name },
  );
}

export type RotationCloudflareClient = Readonly<{
  /** The script's bindings, or null when the script does not exist. */
  getScriptBindings(scriptName: string): Promise<ReadonlyArray<ScriptBinding> | null>;
  /** The bindings in the PATCH result, or null when the result has none. */
  patchScriptBindings(
    scriptName: string,
    bindings: ReadonlyArray<Record<string, string>>,
  ): Promise<ReadonlyArray<ScriptBinding> | null>;
}>;

export function createRotationCloudflareClient(
  input: Readonly<{
    accountId: string;
    apiToken: string;
    dispatchNamespace: string;
    budget: RotationBudget;
    fetch?: typeof fetch;
  }>,
): RotationCloudflareClient {
  const api = platformCloudflareApi(input.apiToken, input.fetch ? { fetch: input.fetch } : {});
  const scriptPath = (scriptName: string, leaf: 'bindings' | 'settings') =>
    apiPath`/accounts/${input.accountId}/workers/dispatch/namespaces/${input.dispatchNamespace}/scripts/${scriptName}/${leaf}`;

  async function request<T>(method: 'GET' | 'PATCH', path: string, form?: FormData): Promise<T> {
    const { budget } = input;
    const remainingMs = budget.deadline - Date.now();
    if (budget.cfCallsRemaining <= 0 || remainingMs < MIN_REQUEST_MS) {
      throw new RotationBudgetExhaustedError();
    }
    budget.cfCallsRemaining -= 1;
    try {
      return await api.request<T>(method, path, {
        ...(form ? { form } : {}),
        deadlineMs: Math.min(REQUEST_TIMEOUT_MS, remainingMs),
      });
    } catch (error) {
      if (error instanceof CloudflareApiError && error.status === 429) {
        throw new CloudflareRateLimitError(
          error.retryAfterMs === undefined
            ? DEFAULT_RETRY_AFTER_SECONDS
            : Math.ceil(error.retryAfterMs / 1000),
        );
      }
      throw error;
    }
  }

  return {
    async getScriptBindings(scriptName) {
      try {
        return await request<ReadonlyArray<ScriptBinding>>(
          'GET',
          scriptPath(scriptName, 'bindings'),
        );
      } catch (error) {
        if (isCloudflareNotFound(error)) {
          return null;
        }
        throw error;
      }
    },
    async patchScriptBindings(scriptName, bindings) {
      const form = new FormData();
      form.append(
        'settings',
        new Blob([JSON.stringify({ bindings })], { type: 'application/json' }),
      );
      const result = await request<{ bindings?: ReadonlyArray<ScriptBinding> } | null>(
        'PATCH',
        scriptPath(scriptName, 'settings'),
        form,
      );
      return Array.isArray(result?.bindings) ? result.bindings : null;
    },
  };
}
