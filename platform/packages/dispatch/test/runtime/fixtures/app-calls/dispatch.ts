/**
 * The platform's dispatch Worker as `app-calls.test.ts` runs it in Miniflare: the real fetch
 * handler and `AppCallDispatcher`, with stand-ins for the bindings Miniflare can't provide.
 *
 * - `DISPATCH` resolves a Worker name to the service binding `TENANT_<NAME>`, as the dispatch
 *   namespace resolves it to the tenant's script.
 * - Analytics Engine and the usage queue keep what they are sent, for `control.test` to read.
 * - `control.test/clock?offset=` moves this isolate's `Date.now()`, so a test can have dispatch
 *   issue a grant that has already expired by the time the caller uses it.
 * - `control.test/grant-key-reads` returns how often dispatch read the person grant key since the
 *   last read, which it does for each grant it issues.
 * - `control.test/app-call-logs` returns the `[app-call]` lines dispatch logged since the last read.
 * - `control.test/app-calls?application=&base=` gives `AppCallDispatcher` alone another
 *   `PLATFORM_APPLICATION` and `BASE_HOSTNAME`, such as a workers.dev installation's, and
 *   `?routing=fail` makes its `ROUTING` reads throw. Public traffic keeps the harness's own.
 */
import type { Env } from '../../../../src/env.ts';
import dispatcher, {
  AppCallDispatcher as PlatformAppCallDispatcher,
} from '../../../../src/index.ts';

type MiniflareBindings = Record<string, unknown>;

const dataPoints: Array<AnalyticsEngineDataPoint> = [];
const usageEvents: Array<unknown> = [];
let clockOffsetMs = 0;
const appCallLogs: Array<unknown> = [];
let grantKeyReads = 0;
const consoleLog = console.log.bind(console);
console.log = (...args: Array<unknown>) => {
  if (args[0] === '[app-call]') {
    appCallLogs.push(args[1]);
  }
  consoleLog(...args);
};
let appCallOverrides: { application?: string; base?: string; routingFails?: boolean } = {};
const systemNow = Date.now.bind(Date);
Date.now = () => systemNow() + clockOffsetMs;

function platformEnv(env: MiniflareBindings): Env {
  const routing = env.ROUTING as KVNamespace;
  return {
    ...env,
    ROUTING: {
      get(name: string, options?: KVNamespaceGetOptions<'text'>) {
        if (name === '__void:person-grant-key:v1') {
          grantKeyReads += 1;
        }
        return routing.get(name, options);
      },
      getWithMetadata: routing.getWithMetadata.bind(routing),
      put: routing.put.bind(routing),
      delete: routing.delete.bind(routing),
      list: routing.list.bind(routing),
    },
    DISPATCH: {
      get(workerName: string) {
        const tenant = env[`TENANT_${workerName.toUpperCase().replaceAll('-', '_')}`];
        if (!tenant) {
          throw new Error(`Worker not found: ${workerName}`);
        }
        return tenant;
      },
    },
    ANALYTICS: {
      writeDataPoint(point: AnalyticsEngineDataPoint) {
        dataPoints.push(point);
      },
    },
    LOGS: { writeDataPoint() {} },
    USAGE_QUEUE: {
      async send(message: unknown) {
        usageEvents.push(message);
      },
    },
  } as unknown as Env;
}

export default {
  async fetch(request: Request, env: MiniflareBindings, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.hostname === 'control.test') {
      if (url.pathname === '/data-points') {
        return Response.json(dataPoints.splice(0));
      }
      if (url.pathname === '/usage-events') {
        return Response.json(usageEvents.splice(0));
      }
      if (url.pathname === '/grant-key-reads') {
        const reads = grantKeyReads;
        grantKeyReads = 0;
        return Response.json(reads);
      }
      if (url.pathname === '/app-call-logs') {
        return Response.json(appCallLogs.splice(0));
      }
      if (url.pathname === '/app-calls') {
        appCallOverrides = {
          application: url.searchParams.get('application') ?? undefined,
          base: url.searchParams.get('base') ?? undefined,
          routingFails: url.searchParams.get('routing') === 'fail',
        };
        return new Response(null, { status: 204 });
      }
      if (url.pathname === '/clock') {
        clockOffsetMs = Number(url.searchParams.get('offset') ?? 0);
        return new Response(null, { status: 204 });
      }
      return new Response('unknown control path', { status: 404 });
    }
    return dispatcher.fetch(request, platformEnv(env), ctx);
  },
};

export class AppCallDispatcher extends PlatformAppCallDispatcher {
  constructor(ctx: ExecutionContext, env: MiniflareBindings) {
    const { application, base, routingFails } = appCallOverrides;
    const platform = platformEnv({
      ...env,
      ...(application && { PLATFORM_APPLICATION: application }),
      ...(base && { BASE_HOSTNAME: base }),
    });
    super(
      ctx,
      routingFails
        ? {
            ...platform,
            ROUTING: {
              ...platform.ROUTING,
              get: () => Promise.reject(new Error('KV read failed')),
            },
          }
        : platform,
    );
  }
}
