import { FLAGSHIP_BINDING, isFlagshipFlagKey, isRecord } from '@void/deploy-core';
import { cfAccessHeaders } from '../../shared/cf-access.ts';
import { getRawRuntimeEnv } from '../env/raw.ts';

const WARNING: unique symbol = Symbol.for('void.flags.missingBinding');
const globals = globalThis as { [WARNING]?: true };

function fallbackWithoutBinding(value: boolean): boolean {
  if (!globals[WARNING]) {
    globals[WARNING] = true;
    console.warn('[void/flags] FLAGS binding is unavailable. Using declared fallbacks.');
  }
  return value;
}

function isJsonValue(value: unknown, ancestors: Set<object>): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return true;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value);
  }
  if (typeof value !== 'object' || ancestors.has(value)) {
    return false;
  }
  const array = Array.isArray(value);
  const proto: unknown = Object.getPrototypeOf(value);
  if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) {
    return false;
  }
  const fields = Object.getOwnPropertyDescriptors(value);
  if (typeof fields.toJSON?.value === 'function' || fields.toJSON?.get) {
    return false;
  }
  const entries = Object.entries(fields).filter(([, field]) => field.enumerable);
  if (array && (entries.length !== value.length || entries.some(([key], i) => key !== String(i)))) {
    return false;
  }
  ancestors.add(value);
  const valid = entries.every(
    ([, field]) => 'value' in field && isJsonValue(field.value, ancestors),
  );
  ancestors.delete(value);
  return valid;
}

function validContext(context: FlagshipEvaluationContext): boolean {
  try {
    return isRecord(context) && isJsonValue(context, new Set());
  } catch {
    return false;
  }
}

type FlagReader<Key extends string> = {
  getBoolean(key: Key, context?: FlagshipEvaluationContext): Promise<boolean>;
};

export function defineFlags<const Defaults extends Record<string, boolean>>(
  defaults: Defaults,
): FlagReader<`${Extract<keyof Defaults, string | number>}`> {
  const values = new Map<string, boolean>();
  for (const [key, value] of Object.entries(defaults)) {
    if (!isFlagshipFlagKey(key) || typeof value !== 'boolean') {
      throw new TypeError(
        'Flag declarations require keys of 1–64 letters, digits, underscores or hyphens and Boolean defaults.',
      );
    }
    values.set(key, value);
  }

  return {
    async getBoolean(key, context) {
      const fallback = values.get(key);
      if (fallback === undefined) {
        throw new TypeError('Unknown flag: ' + key);
      }
      if (context !== undefined && !validContext(context)) {
        return fallback;
      }
      let env: ReturnType<typeof getRawRuntimeEnv>;
      try {
        env = getRawRuntimeEnv();
      } catch {
        return fallbackWithoutBinding(fallback);
      }
      const binding = env[FLAGSHIP_BINDING] as Flagship | null | undefined;
      if (binding !== null && binding !== undefined) {
        if (typeof binding.getBooleanValue === 'function') {
          try {
            const value = await binding.getBooleanValue(key, fallback, context);
            if (typeof value === 'boolean') {
              return value;
            }
          } catch (error) {
            if (
              !(error instanceof TypeError) ||
              (error.message !==
                'The RPC receiver does not implement the method "getBooleanValue".' &&
                !/^Expected ".+" export of ".+" to be a subclass of `WorkerEntrypoint` for RPC\.$/.test(
                  error.message,
                ))
            ) {
              throw error;
            }
          }
        }
        return fallbackWithoutBinding(fallback);
      }
      if ((globalThis as { __VOID_FLAGSHIP_PROXY__?: true }).__VOID_FLAGSHIP_PROXY__) {
        const { __VOID_TOKEN: token, __VOID_PROJECT_ID: projectId, __VOID_PROXY_URL: url } = env;
        if (typeof token === 'string' && typeof projectId === 'string' && typeof url === 'string') {
          let body: string;
          try {
            body = JSON.stringify({ flagKey: key, context, projectId });
          } catch {
            return fallback;
          }
          const response = await fetch(url + '/flags/evaluate', {
            method: 'POST',
            headers: {
              ...cfAccessHeaders(env, url),
              Authorization: 'Bearer ' + token,
              'Content-Type': 'application/json',
            },
            redirect: 'manual',
            body,
          });
          // Older managed proxies return Hono's plain-text 404 for this route.
          if (response.status === 404 && (await response.text()) === '404 Not Found') {
            return fallbackWithoutBinding(fallback);
          }
          if (!response.ok && response.status !== 501) {
            throw new Error('remote: Flag evaluation failed (HTTP ' + response.status + ').');
          }
          const result: unknown = await response.json();
          if (isRecord(result)) {
            if (
              response.status === 501 &&
              result.capability === 'flagship' &&
              result.error === 'platform capability unavailable'
            ) {
              return fallbackWithoutBinding(fallback);
            }
            if (response.ok && (result.value === null || typeof result.value === 'boolean')) {
              return result.value ?? fallback;
            }
          }
          throw new Error('remote: Invalid flag evaluation response.');
        }
      }
      return fallbackWithoutBinding(fallback);
    },
  };
}
