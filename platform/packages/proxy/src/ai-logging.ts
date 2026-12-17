import {
  AI_LOGGING_CACHE_TTL_SECONDS,
  aiLoggingKey,
  parsePublishedAiLogging,
} from '@void/platform/ai-logging';
import type { AiLoggingMode } from '@void/platform/ai-logging';
import type { Context } from 'hono';
import type { ProxyEnv } from './types.ts';

export type AiLoggingRead =
  | Readonly<{ ok: true; mode: AiLoggingMode }>
  | Readonly<{ ok: false; response: Response }>;

/** Why a project's AI logging mode could not be used, with the status and body to answer. */
export type AiLoggingRefusal = Readonly<{
  error: 'ai_logging_policy_unavailable' | 'ai_logging_policy_invalid';
  message: string;
}>;

/**
 * Reads the project's published AI logging mode from ROUTING KV. A missing key
 * inherits the gateway setting. A failed read or an unknown value refuses the AI
 * call, so an operator's choice is never silently replaced by the gateway default.
 */
export async function readProjectAiLoggingMode(
  env: Pick<ProxyEnv['Bindings'], 'ROUTING'>,
  projectId: string,
): Promise<
  Readonly<{ ok: true; mode: AiLoggingMode }> | Readonly<{ ok: false; refusal: AiLoggingRefusal }>
> {
  let value: string | null;
  try {
    value = await env.ROUTING.get(aiLoggingKey(projectId), {
      cacheTtl: AI_LOGGING_CACHE_TTL_SECONDS,
    });
  } catch (error) {
    console.error('[ai] logging setting unavailable', {
      projectId,
      reason: 'kv_error',
      error: error instanceof Error ? error.name : typeof error,
    });
    return {
      ok: false,
      refusal: {
        error: 'ai_logging_policy_unavailable',
        message:
          'AI is temporarily unavailable because its logging setting could not be read. Try again shortly.',
      },
    };
  }
  const mode = parsePublishedAiLogging(value);
  if (mode === undefined) {
    // Log the length only: the value is operator data and never echoed.
    console.error('[ai] logging setting unavailable', {
      projectId,
      reason: 'invalid_value',
      valueLength: value?.length ?? 0,
    });
    return {
      ok: false,
      refusal: {
        error: 'ai_logging_policy_invalid',
        message:
          'AI is unavailable because the AI logging setting for this project is not valid. Ask a platform administrator to set the AI logging setting again.',
      },
    };
  }
  return { ok: true, mode };
}

/** `readProjectAiLoggingMode` for a proxy route, answering a refusal with a 503. */
export async function readAiLoggingMode(context: Context<ProxyEnv>): Promise<AiLoggingRead> {
  const read = await readProjectAiLoggingMode(context.env, context.get('projectId'));
  return read.ok ? read : { ok: false, response: aiLoggingRefusalResponse(context, read.refusal) };
}

/** The 503 a proxy route answers when the project's AI logging setting can't be used. */
export function aiLoggingRefusalResponse(
  context: Context<ProxyEnv>,
  refusal: AiLoggingRefusal,
): Response {
  return context.json(
    refusal,
    503,
    refusal.error === 'ai_logging_policy_unavailable' ? { 'Retry-After': '5' } : undefined,
  );
}

type LoggingControls = Readonly<{ collectLog: boolean; payload: boolean }>;

/**
 * The one place that maps a mode to AI Gateway logging controls. `null` sends
 * nothing, so the gateway's own setting applies.
 *
 * Binding calls (`run`, `toMarkdown`) send `gateway.collectLog` plus the
 * `cf-aig-collect-log-payload` extra header. Cloudflare documents only
 * `collectLog` for the binding; if the payload header turns out to be ignored
 * there, change `metadata` here to `{ collectLog: false, payload: false }`.
 */
const BINDING_LOGGING: Readonly<Record<AiLoggingMode, LoggingControls | null>> = {
  inherit: null,
  off: { collectLog: false, payload: false },
  metadata: { collectLog: true, payload: false },
  full: { collectLog: true, payload: true },
};

/** Provider-native calls send `cf-aig-collect-log` and `cf-aig-collect-log-payload`. */
const PROVIDER_LOGGING: Readonly<Record<AiLoggingMode, LoggingControls | null>> = {
  inherit: null,
  off: { collectLog: false, payload: false },
  metadata: { collectLog: true, payload: false },
  full: { collectLog: true, payload: true },
};

export function bindingAiLogging(mode: AiLoggingMode): LoggingControls | null {
  return BINDING_LOGGING[mode];
}

export function applyAiLoggingHeaders(headers: Headers, mode: AiLoggingMode): void {
  const controls = PROVIDER_LOGGING[mode];
  if (controls) {
    headers.set('cf-aig-collect-log', String(controls.collectLog));
    headers.set('cf-aig-collect-log-payload', String(controls.payload));
  }
}
