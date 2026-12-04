import { FLAGSHIP_BINDING, isFlagshipFlagKey, isRecord } from '@void/deploy-core';
import { Hono } from 'hono';
import { proxyCapabilityEnabled } from './capabilities.ts';
import { resolveResource } from './resolve.ts';
import type { ProxyEnv } from './types.ts';

export const flags = new Hono<ProxyEnv>();

flags.post('/evaluate', async (context) => {
  const env = context.env;
  if (
    !env.PLATFORM_CAPABILITIES ||
    !proxyCapabilityEnabled(env.PLATFORM_CAPABILITIES, 'flagship')
  ) {
    return context.json({ error: 'platform capability unavailable', capability: 'flagship' }, 501);
  }
  const { flagKey, context: attributes } = context.get('body');
  if (!isFlagshipFlagKey(flagKey)) {
    return context.json({ error: 'A valid Flagship flag key is required.' }, 400);
  }
  if (attributes !== undefined && !isRecord(attributes)) {
    return context.json({ value: null });
  }

  try {
    const appId = await resolveResource(
      env.API,
      env.JWT_SECRET,
      context.get('projectId'),
      'flagship',
      FLAGSHIP_BINDING,
    );
    if (appId === null) {
      return context.json({ value: null });
    }
    const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/flagship/apps/${encodeURIComponent(appId)}/evaluate`;
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
      headers: { Authorization: `Bearer ${env.CF_API_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ flagKey, context: attributes }),
    });
    const result: unknown = await response.json().catch(() => null);
    if (isRecord(result)) {
      if (
        !response.ok &&
        [400, 404, 500].includes(response.status) &&
        ['FLAG_NOT_FOUND', 'INVALID_CONTEXT', 'TYPE_MISMATCH', 'PARSE_ERROR', 'GENERAL'].some(
          (code) => code === result.errorCode,
        )
      ) {
        return context.json({ value: null });
      }
      if (
        response.ok &&
        result.flagKey === flagKey &&
        typeof result.variant === 'string' &&
        typeof result.reason === 'string' &&
        Object.hasOwn(result, 'value')
      ) {
        return context.json({ value: typeof result.value === 'boolean' ? result.value : null });
      }
    }
    return context.json({ error: 'Flagship evaluation failed', status: response.status }, 502);
  } catch {
    return context.json({ error: 'Flagship evaluation failed' }, 502);
  }
});
