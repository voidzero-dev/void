/**
 * The platform's dispatch Worker as `app-calls.test.ts` runs it in Miniflare: the real fetch
 * handler and `AppCallDispatcher`, with stand-ins for the bindings Miniflare can't provide.
 *
 * - `DISPATCH` resolves a Worker name to the service binding `TENANT_<NAME>`, as the dispatch
 *   namespace resolves it to the tenant's script.
 * - Analytics Engine and the usage queue keep what they are sent, for `control.test` to read.
 * - `control.test/clock?offset=` moves this isolate's `Date.now()`, so a test can have dispatch
 *   issue a grant that has already expired by the time the caller uses it.
 */
import type { Env } from '../../../../src/env.ts';
import dispatcher, {
  AppCallDispatcher as PlatformAppCallDispatcher,
} from '../../../../src/index.ts';

type MiniflareBindings = Record<string, unknown>;

const dataPoints: Array<AnalyticsEngineDataPoint> = [];
const usageEvents: Array<unknown> = [];
let clockOffsetMs = 0;
const systemNow = Date.now.bind(Date);
Date.now = () => systemNow() + clockOffsetMs;

function platformEnv(env: MiniflareBindings): Env {
  return {
    ...env,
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
    super(ctx, platformEnv(env));
  }
}
