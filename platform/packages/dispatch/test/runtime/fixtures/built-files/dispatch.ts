/**
 * The platform's dispatch Worker as `built-files.test.ts` runs it in Miniflare: the real fetch
 * handler, with a stand-in for the dispatch namespace and with storage reads that can be counted
 * and slowed down.
 *
 * - `control.test/delay?ms=` sets how long each asset index and R2 read takes, as at a location
 *   that has none of them cached.
 * - `control.test/reads` returns how many of those reads dispatch started since the last call.
 */
import type { Env } from '../../../../src/env.ts';
import dispatcher from '../../../../src/index.ts';

type MiniflareBindings = {
  ROUTING: KVNamespace;
  STATIC_ASSETS_R2: R2Bucket;
} & Record<string, unknown>;

let delayMs = 0;
let reads = 0;

async function storageRead(): Promise<void> {
  reads++;
  if (delayMs > 0) {
    await new Promise((resolve) => {
      setTimeout(resolve, delayMs);
    });
  }
}

let platformEnv: Env | undefined;

/** One object per isolate, as the runtime gives dispatch, which keys its caches by binding. */
function createPlatformEnv(env: MiniflareBindings): Env {
  return {
    ...env,
    ROUTING: {
      async get(key: string) {
        if (key.startsWith('manifest:')) {
          await storageRead();
        }
        return env.ROUTING.get(key);
      },
    },
    STATIC_ASSETS_R2: {
      async get(key: string, options?: R2GetOptions) {
        await storageRead();
        return env.STATIC_ASSETS_R2.get(key, options);
      },
      put: async (...args: Parameters<R2Bucket['put']>) => env.STATIC_ASSETS_R2.put(...args),
      delete: async (keys: string | Array<string>) => env.STATIC_ASSETS_R2.delete(keys),
      head: async (key: string) => env.STATIC_ASSETS_R2.head(key),
      list: async (options?: R2ListOptions) => env.STATIC_ASSETS_R2.list(options),
    },
    DISPATCH: { get: (workerName: string) => env[workerName] },
    ANALYTICS: { writeDataPoint() {} },
    LOGS: { writeDataPoint() {} },
  } as unknown as Env;
}

export default {
  async fetch(request: Request, env: MiniflareBindings, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.hostname === 'control.test') {
      if (url.pathname === '/delay') {
        delayMs = Number(url.searchParams.get('ms'));
      }
      const counted = reads;
      reads = 0;
      return Response.json(counted);
    }
    platformEnv ??= createPlatformEnv(env);
    return dispatcher.fetch(request, platformEnv, ctx);
  },
};
