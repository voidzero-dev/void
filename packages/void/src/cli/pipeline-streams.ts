import { isRecord } from '@void/deploy-core';
import { configuredBindingEntries } from './binding-entries.ts';

type CloudflareConfigFields = Readonly<Record<string, unknown>>;

/** Stands in for a stream the config leaves out. A Void platform binds the project's own. */
const PLATFORM_PIPELINE_STREAM = 'void-platform-stream';

/**
 * Names a stream for each pipeline that has none. An app that only deploys to a Void platform can't
 * name one, but Wrangler, cf and the framework tools that read Void's config refuse it without.
 */
export function withPipelineStreams<Config extends CloudflareConfigFields>(config: Config): Config {
  if (!Array.isArray(config.pipelines)) {
    return config;
  }
  return {
    ...config,
    pipelines: config.pipelines.map((entry: unknown) =>
      isRecord(entry) && entry.stream === undefined && entry.pipeline === undefined
        ? { ...entry, stream: PLATFORM_PIPELINE_STREAM }
        : entry,
    ),
  };
}

/** Only a Void platform creates a stream, so a direct deploy stops for an entry without one. */
export function requirePipelineStream(binding: string, stream: unknown): string {
  if (typeof stream !== 'string' || !stream || stream === PLATFORM_PIPELINE_STREAM) {
    throw new Error(
      `deploy: The ${binding} entry of cloudflare.pipelines in void.config.ts has no \`stream\`. Create a stream in your Cloudflare account and set its ID. Only a Void platform creates one for you.`,
    );
  }
  return stream;
}

export function requirePipelineStreams(config: CloudflareConfigFields): void {
  for (const { binding, stream, pipeline } of configuredBindingEntries(config, 'pipelines')) {
    requirePipelineStream(binding, stream ?? pipeline);
  }
}
