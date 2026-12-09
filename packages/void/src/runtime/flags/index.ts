import { FLAGSHIP_BINDING, isFlagshipFlagKey, isFlagshipValue, isRecord } from '@void/deploy-core';
import type { FlagshipValue } from '@void/deploy-core';
import { cfAccessHeaders } from '../../shared/cf-access.ts';
import { getRawRuntimeEnv } from '../env/raw.ts';

const WARNING: unique symbol = Symbol.for('void.flags.missingBinding');
const globals = globalThis as { [WARNING]?: true };

type Widen<T> = T extends boolean
  ? boolean
  : T extends number
    ? number
    : T extends string
      ? string
      : T extends ReadonlyArray<infer Item>
        ? Array<Widen<Item>>
        : T extends object
          ? { -readonly [K in keyof T]: Widen<T[K]> }
          : T;

// Named interfaces do not have an index signature. Check each declared field for JSON compatibility.
type JsonDeclaration<T> = T extends FlagshipValue | null
  ? T
  : T extends (...args: Array<never>) => unknown
    ? never
    : T extends object
      ? { [K in keyof T]: JsonDeclaration<T[K]> }
      : never;

export type FlagDetails<T> = FlagshipEvaluationDetails<T> & {
  metadata?: Readonly<Record<string, string | number | boolean>>;
};

type NamedDefaults<T> = { [K in keyof T as `${Extract<K, string | number>}`]: T[K] };
type BooleanKey<T> = { [K in keyof T]: T[K] extends boolean ? K : never }[keyof T];
type Reader<T, BooleanKeys = BooleanKey<T>> = {
  getValue<K extends keyof T>(key: K, context?: FlagshipEvaluationContext): Promise<Widen<T[K]>>;
  getDetails<K extends keyof T>(
    key: K,
    context?: FlagshipEvaluationContext,
  ): Promise<FlagDetails<Widen<T[K]>>>;
  getBoolean(key: BooleanKeys, context?: FlagshipEvaluationContext): Promise<boolean>;
};
type BooleanReader<Key extends string> = Reader<Record<Key, boolean>, Key>;

function unavailable(flagKey: string, value: FlagshipValue) {
  if (!globals[WARNING]) {
    globals[WARNING] = true;
    console.warn('[void/flags] FLAGS binding is unavailable. Using declared fallbacks.');
  }
  return { flagKey, value, reason: 'ERROR', errorCode: 'PROVIDER_NOT_READY' };
}

function matches(value: unknown, fallback: FlagshipValue): value is FlagshipValue {
  return (
    typeof value === typeof fallback &&
    Array.isArray(value) === Array.isArray(fallback) &&
    isFlagshipValue(value)
  );
}

type Evaluation = FlagDetails<FlagshipValue>;
type Method = `get${'Boolean' | 'Number' | 'String' | 'Object'}${'Details' | 'Value'}`;
type NativeBinding = Partial<
  Record<
    Method,
    (key: string, fallback: FlagshipValue, context?: FlagshipEvaluationContext) => Promise<unknown>
  >
>;

function isFlagMetadata(
  value: Record<string, unknown>,
): value is NonNullable<Evaluation['metadata']> {
  return Object.values(value).every(
    (field) =>
      typeof field === 'string' ||
      typeof field === 'boolean' ||
      (typeof field === 'number' && Number.isFinite(field)),
  );
}

function readDetails(
  flagKey: string,
  result: Record<string, unknown>,
  fallback: FlagshipValue,
): Evaluation {
  const { variant, reason, errorCode, errorMessage, metadata } = result;
  const info = {
    ...(typeof variant === 'string' && { variant }),
    ...(typeof reason === 'string' && { reason }),
    ...(isRecord(metadata) && isFlagMetadata(metadata) && { metadata }),
  };
  if (typeof errorCode === 'string') {
    return {
      flagKey,
      value: fallback,
      ...info,
      errorCode,
      ...(typeof errorMessage === 'string' && { errorMessage }),
    };
  }
  const value = result.value;
  if (!matches(value, fallback)) {
    return {
      flagKey,
      value: fallback,
      reason: 'ERROR',
      errorCode: 'TYPE_MISMATCH',
      ...(info.metadata && { metadata: info.metadata }),
    };
  }
  return { flagKey, value, ...info };
}

async function evaluateNative(
  binding: NativeBinding,
  flagKey: string,
  fallback: FlagshipValue,
  context: FlagshipEvaluationContext | undefined,
  details: boolean,
): Promise<Evaluation> {
  const type =
    typeof fallback === 'boolean'
      ? 'Boolean'
      : typeof fallback === 'string'
        ? 'String'
        : typeof fallback === 'number'
          ? 'Number'
          : 'Object';
  // Miniflare proxies a top-level object into Node. The details envelope carries its value as JSON.
  const useDetails = details || type === 'Object';
  const method: Method = `get${type}${useDetails ? 'Details' : 'Value'}`;
  if (typeof binding[method] === 'function') {
    try {
      const result = await binding[method](flagKey, fallback, context);
      if (useDetails && isRecord(result) && result.flagKey === flagKey) {
        return readDetails(flagKey, result, fallback);
      }
      if (!useDetails && matches(result, fallback)) {
        return { flagKey, value: result };
      }
      return { flagKey, value: fallback, reason: 'ERROR', errorCode: 'TYPE_MISMATCH' };
    } catch (error) {
      if (
        !(error instanceof TypeError) ||
        (error.message !== `The RPC receiver does not implement the method "${method}".` &&
          !/^Expected ".+" export of ".+" to be a subclass of `WorkerEntrypoint` for RPC\.$/.test(
            error.message,
          ))
      ) {
        throw error;
      }
    }
  }
  return unavailable(flagKey, fallback);
}

async function evaluate(
  flagKey: string,
  fallback: FlagshipValue,
  context: FlagshipEvaluationContext | undefined,
  details: boolean,
): Promise<Evaluation> {
  const failure = (errorCode: string): Evaluation => ({
    flagKey,
    value: fallback,
    reason: 'ERROR',
    errorCode,
  });
  if (context !== undefined && !(isFlagshipValue(context) && isRecord(context))) {
    return failure('INVALID_CONTEXT');
  }
  let env: ReturnType<typeof getRawRuntimeEnv>;
  try {
    env = getRawRuntimeEnv();
  } catch {
    return unavailable(flagKey, fallback);
  }
  const binding = env[FLAGSHIP_BINDING] as NativeBinding | null | undefined;
  if (binding !== null && binding !== undefined) {
    return evaluateNative(binding, flagKey, fallback, context, details);
  }
  const { __VOID_TOKEN: token, __VOID_PROJECT_ID: projectId, __VOID_PROXY_URL: url } = env;
  if (
    !(globalThis as { __VOID_FLAGSHIP_PROXY__?: true }).__VOID_FLAGSHIP_PROXY__ ||
    typeof token !== 'string' ||
    typeof projectId !== 'string' ||
    typeof url !== 'string'
  ) {
    return unavailable(flagKey, fallback);
  }
  let body: string;
  try {
    // Old proxies ignore the extra field and still return Boolean values.
    body = JSON.stringify({
      flagKey,
      context,
      projectId,
      ...(details || typeof fallback !== 'boolean' ? { details: true } : {}),
    });
  } catch {
    return failure('INVALID_CONTEXT');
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
  if (response.status === 404 && (await response.text()) === '404 Not Found') {
    return unavailable(flagKey, fallback);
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
      return unavailable(flagKey, fallback);
    }
    if (response.ok && result.flagKey === flagKey) {
      if (
        typeof result.errorCode === 'string' ||
        (typeof result.variant === 'string' && typeof result.reason === 'string')
      ) {
        return readDetails(flagKey, result, fallback);
      }
    } else if (response.ok && result.flagKey === undefined) {
      if (result.value === null) {
        return { flagKey, value: fallback };
      }
      if (typeof result.value === 'boolean') {
        return typeof fallback === 'boolean'
          ? { flagKey, value: result.value }
          : failure('TYPE_MISMATCH');
      }
    }
  }
  throw new Error('remote: Invalid flag evaluation response.');
}

export function defineFlags<const Defaults extends Record<string, boolean>>(
  defaults: Defaults,
): BooleanReader<`${Extract<keyof Defaults, string | number>}`>;
export function defineFlags<Defaults extends Record<string, unknown>>(
  defaults: Defaults & { [K in keyof Defaults]: Exclude<JsonDeclaration<Defaults[K]>, null> },
): Reader<NamedDefaults<Defaults>>;
export function defineFlags(defaults: Record<string, unknown>) {
  const values = new Map<string, FlagshipValue>();
  for (const [key, value] of Object.entries(defaults)) {
    if (!isFlagshipFlagKey(key) || !isFlagshipValue(value)) {
      throw new TypeError(
        'Flag declarations require a valid flag key and a boolean, string, finite number, JSON object, or array.',
      );
    }
    values.set(key, typeof value === 'object' ? structuredClone(value) : value);
  }
  function fallback(key: string) {
    const value = values.get(key);
    if (value === undefined) {
      throw new TypeError('Unknown flag: ' + key);
    }
    return typeof value === 'object' ? structuredClone(value) : value;
  }
  return {
    async getBoolean(key: string, context?: FlagshipEvaluationContext) {
      const value = fallback(key);
      if (typeof value !== 'boolean') {
        throw new TypeError('Expected a boolean flag: ' + key);
      }
      return (await evaluate(key, value, context, false)).value;
    },
    async getValue(key: string, context?: FlagshipEvaluationContext) {
      return (await evaluate(key, fallback(key), context, false)).value;
    },
    async getDetails(key: string, context?: FlagshipEvaluationContext) {
      return evaluate(key, fallback(key), context, true);
    },
  };
}
