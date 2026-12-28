import { isRecord } from '@void/deploy-core';
import { platformFeatureOffMessage } from '@void/platform';
import { withFeatureSettings } from '@voidcloud/api/feature-settings';
import { isProjectId } from '@voidcloud/api/id';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { readProjectAiLoggingMode } from './ai-logging.ts';
import { DEFAULT_GATEWAY_ID, projectGatewayOptions } from './ai.ts';
import { proxyCapabilityEnabled } from './capabilities.ts';
import { isUsageBlocked } from './metered.ts';
import { isPlatformDisabled } from './platform-lifecycle.ts';
import type { Env } from './types.ts';

/**
 * Identity the API sets on a tenant's Workers AI service binding. Cloudflare
 * fixes `props` at upload time, so tenant code cannot claim another project.
 */
export type WorkersAiProps = Readonly<{ projectId: string }>;

/** Documented, so apps can tell the monthly limit from other failures. */
export const WORKERS_AI_USAGE_LIMIT_MESSAGE = 'AI usage limit exceeded';

function workersAiUnavailable(feature: string): string {
  return `${feature} is not available on Void platform deploys. Deploy with \`void deploy --platform cloudflare\` to use your own Workers AI binding.`;
}

/**
 * The project a call bills to, after the checks `/ai/*` applies: a valid identity, an
 * enabled platform and `ai` capability, and no monthly block.
 */
async function admitWorkersAi(
  deployedEnv: Env,
  projectId: unknown,
): Promise<Readonly<{ env: Env; projectId: string }>> {
  if (typeof projectId !== 'string' || !isProjectId(projectId)) {
    throw new Error('This Workers AI binding has no valid project identity.');
  }
  const env = await withFeatureSettings(deployedEnv);
  if (await isPlatformDisabled(env)) {
    throw new Error('Platform disabled');
  }
  if (!proxyCapabilityEnabled(env.PLATFORM_CAPABILITIES, 'ai')) {
    throw new Error(platformFeatureOffMessage('ai', env));
  }
  if (await isUsageBlocked(env, 'ai', projectId)) {
    throw new Error(WORKERS_AI_USAGE_LIMIT_MESSAGE);
  }
  return { env, projectId };
}

/** Gateway options that tag the call with the project, shared with `/ai/run`. */
async function workersAiGatewayOptions(env: Env, projectId: string, options: unknown) {
  const gateway = await projectGatewayOptions(env, projectId, options);
  if (!gateway.ok) {
    throw new Error(gateway.refusal.message);
  }
  return gateway.options;
}

/**
 * Tenant Workers AI binding on Void platforms, under the app's own binding name.
 * `run()`, `models()` and `toMarkdown()` match the native binding and go through the
 * platform gateway with the project's usage tag, so `void/ai` and this binding share
 * one allowance. `websearch()` isn't metered.
 */
export class WorkersAi extends WorkerEntrypoint<Env, WorkersAiProps> {
  // oxlint-disable-next-line quality/no-unknown-returns -- Workers AI returns provider-specific values or a stream.
  async run(model: string, inputs: unknown, options?: unknown): Promise<unknown> {
    const { env, projectId } = await admitWorkersAi(this.env, this.ctx.props?.projectId);
    if (typeof model !== 'string' || !model) {
      throw new TypeError('Workers AI run() needs a model name.');
    }
    return env.AI.run(model, inputs, {
      ...(await workersAiGatewayOptions(env, projectId, options)),
    });
  }

  // oxlint-disable-next-line quality/no-unknown-returns -- Workers AI owns the model-list response.
  async models(params?: unknown): Promise<unknown> {
    await admitWorkersAi(this.env, this.ctx.props?.projectId);
    return this.env.AI.models(params);
  }

  // oxlint-disable-next-line quality/no-unknown-returns -- Workers AI owns the format-conversion response.
  async toMarkdown(files: unknown, options?: unknown): Promise<unknown> {
    const { env, projectId } = await admitWorkersAi(this.env, this.ctx.props?.projectId);
    return env.AI.toMarkdown(files, await workersAiGatewayOptions(env, projectId, options));
  }

  /**
   * Web Search through the platform's gateway. The app's `gatewayId` and `byokAlias` would name
   * the operator's gateways and stored keys, so only the search itself is passed on.
   */
  async websearch(request: unknown): Promise<Response> {
    const { env, projectId } = await admitWorkersAi(this.env, this.ctx.props?.projectId);
    // Hosted Void Cloud sets no capabilities, which turns the older ones on. This one is off there.
    const { PLATFORM_CAPABILITIES } = env;
    if (!PLATFORM_CAPABILITIES || !proxyCapabilityEnabled(PLATFORM_CAPABILITIES, 'webSearch')) {
      throw new Error(platformFeatureOffMessage('webSearch', env));
    }
    if (!isRecord(request)) {
      throw new TypeError('Workers AI websearch() needs an object with a query.');
    }
    const logging = await readProjectAiLoggingMode(env, projectId);
    if (!logging.ok) {
      throw new Error(logging.refusal.message);
    }
    // Cloudflare stores the query in the gateway's log whatever the logging headers say.
    if (logging.mode === 'off' || logging.mode === 'metadata') {
      throw new Error(
        `Web Search is not available to this project. Its AI logging setting is "${logging.mode}", and Cloudflare always logs the text of a web search.`,
      );
    }
    const { query, provider, limit } = request;
    return env.AI.websearch({
      gatewayId: env.AI_GATEWAY_ID ?? DEFAULT_GATEWAY_ID,
      query,
      provider,
      limit,
    });
  }

  /** Gateway calls would use the platform's gateway outside the project's usage tag. */
  gateway(): never {
    throw new Error(workersAiUnavailable('gateway()'));
  }

  autorag(): never {
    throw new Error(workersAiUnavailable('autorag()'));
  }
}
