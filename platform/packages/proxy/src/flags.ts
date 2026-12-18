import { CLOUDFLARE_CLI_USER_AGENT } from '@void/deploy-cloudflare/api';
import { FLAGS_BINDING, isFlagKey, isFlagValue, isRecord } from '@void/deploy-core';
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
  const { flagKey, context: attributes, details } = context.get('body');
  if (!isFlagKey(flagKey)) {
    return context.json({ error: 'A valid flag key is required.' }, 400);
  }
  const fallback = (errorCode: string, errorMessage?: string) =>
    context.json(
      details === true
        ? { flagKey, value: null, reason: 'ERROR', errorCode, errorMessage }
        : { value: null },
    );
  if (attributes !== undefined && !isRecord(attributes)) {
    return fallback('INVALID_CONTEXT');
  }

  try {
    const appId = await resolveResource(
      env.API,
      env.JWT_SECRET,
      context.get('projectId'),
      'flagship',
      FLAGS_BINDING,
    );
    if (appId === null) {
      return fallback('FLAG_NOT_FOUND');
    }
    const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID)}/flagship/apps/${encodeURIComponent(appId)}/evaluate`;
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${env.CF_API_TOKEN}`,
        'User-Agent': CLOUDFLARE_CLI_USER_AGENT,
        'Content-Type': 'application/json',
      },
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
        return fallback(
          String(result.errorCode),
          typeof result.errorMessage === 'string' ? result.errorMessage : undefined,
        );
      }
      if (
        response.ok &&
        result.flagKey === flagKey &&
        typeof result.variant === 'string' &&
        typeof result.reason === 'string' &&
        Object.hasOwn(result, 'value')
      ) {
        if (details === true && isFlagValue(result.value)) {
          return context.json({
            flagKey,
            value: result.value,
            variant: result.variant,
            ...(isRecord(result.metadata) && { metadata: result.metadata }),
            reason: result.reason,
          });
        }
        return context.json({ value: typeof result.value === 'boolean' ? result.value : null });
      }
    }
    return context.json({ error: 'Flag evaluation failed', status: response.status }, 502);
  } catch {
    return context.json({ error: 'Flag evaluation failed' }, 502);
  }
});
