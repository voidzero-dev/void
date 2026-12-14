import { isProjectId } from '@voidcloud/api/id';
import { deriveAiUsageTag } from '@voidcloud/api/proxy-token';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { readProjectAiLoggingMode } from './ai-logging.ts';
import { DEFAULT_GATEWAY_ID, gatewayOptions } from './ai.ts';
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
async function admitWorkersAi(env: Env, projectId: unknown): Promise<string> {
  if (typeof projectId !== 'string' || !isProjectId(projectId)) {
    throw new Error('This Workers AI binding has no valid project identity.');
  }
  if (await isPlatformDisabled(env)) {
    throw new Error('Platform disabled');
  }
  if (!proxyCapabilityEnabled(env.PLATFORM_CAPABILITIES, 'ai')) {
    throw new Error('This Void platform does not enable AI.');
  }
  if (await isUsageBlocked(env, 'ai', projectId)) {
    throw new Error(WORKERS_AI_USAGE_LIMIT_MESSAGE);
  }
  return projectId;
}

/** Gateway options that tag the call with the project, as `/ai/run` does. */
async function projectGatewayOptions(env: Env, projectId: string, options: unknown) {
  const logging = await readProjectAiLoggingMode(env, projectId);
  if (!logging.ok) {
    throw new Error(logging.refusal.message);
  }
  return gatewayOptions(
    options,
    projectId,
    await deriveAiUsageTag(env.JWT_SECRET, projectId),
    env.AI_GATEWAY_ID ?? DEFAULT_GATEWAY_ID,
    logging.mode,
  );
}

/**
 * Tenant Workers AI binding on Void platforms, under the app's own binding name.
 * `run()`, `models()` and `toMarkdown()` match the native binding and go through the
 * platform gateway with the project's usage tag, so `void/ai` and this binding share
 * one allowance.
 */
export class WorkersAi extends WorkerEntrypoint<Env, WorkersAiProps> {
  // oxlint-disable-next-line quality/no-unknown-returns -- Workers AI returns provider-specific values or a stream.
  async run(model: string, inputs: unknown, options?: unknown): Promise<unknown> {
    const projectId = await admitWorkersAi(this.env, this.ctx.props?.projectId);
    if (typeof model !== 'string' || !model) {
      throw new TypeError('Workers AI run() needs a model name.');
    }
    return this.env.AI.run(model, inputs, {
      ...(await projectGatewayOptions(this.env, projectId, options)),
    });
  }

  // oxlint-disable-next-line quality/no-unknown-returns -- Workers AI owns the model-list response.
  async models(params?: unknown): Promise<unknown> {
    await admitWorkersAi(this.env, this.ctx.props?.projectId);
    return this.env.AI.models(params);
  }

  // oxlint-disable-next-line quality/no-unknown-returns -- Workers AI owns the format-conversion response.
  async toMarkdown(files: unknown, options?: unknown): Promise<unknown> {
    const projectId = await admitWorkersAi(this.env, this.ctx.props?.projectId);
    return this.env.AI.toMarkdown(files, await projectGatewayOptions(this.env, projectId, options));
  }

  /** Gateway calls would use the platform's gateway outside the project's usage tag. */
  gateway(): never {
    throw new Error(workersAiUnavailable('gateway()'));
  }

  autorag(): never {
    throw new Error(workersAiUnavailable('autorag()'));
  }
}
