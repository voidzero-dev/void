import { ProxyKeyring } from '@void/platform/platform-key';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { PlatformBusyError } from '../../src/cloudflare-read-budget.ts';
import type { ReadBudget } from '../../src/cloudflare-read-budget.ts';
import { deriveAiUsageTag } from '../../src/proxy-token.ts';
import {
  AI_USAGE_BATCH_SIZE,
  queryBatchProjectUsageWindows,
  queryProjectAiUsage,
  sumAiUsageForWindows,
} from '../../src/routes/usage.ts';

const apiToken = 'private-cloudflare-token';
const jwtSecret = 'test-jwt-secret';
const since = new Date('2026-09-01T00:00:00.000Z');
const until = new Date('2026-09-02T00:00:00.000Z');

function payload(requests: unknown): unknown {
  return { data: { viewer: { accounts: [{ aiGatewayRequests: requests }] } } };
}

function respond(body: unknown, status = 200): void {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(body, { status }));
}

function query(failOnError = true): Promise<{ neurons: number }> {
  return queryProjectAiUsage(
    'account-1',
    apiToken,
    'void',
    jwtSecret,
    'project-1',
    since,
    until,
    failOnError,
  );
}

afterEach(() => vi.restoreAllMocks());

describe('queryProjectAiUsage strict accounting', () => {
  it('queries the requested ownership interval and converts valid costs to neurons', async () => {
    respond(payload([{ sum: { cost: 0.000022 } }]));

    await expect(query()).resolves.toEqual({ neurons: 2 });

    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe('https://api.cloudflare.com/client/v4/graphql');
    const request = JSON.parse(String(init?.body));
    expect(request.query).toContain('aiGatewayRequests: aiGatewayRequestsAdaptiveGroups(');
    expect(request.query).toContain('limit: 1');
    expect(request.query).toContain('gateway: "void"');
    expect(request.query).toContain(
      `metadataRaw: ${JSON.stringify(
        JSON.stringify({
          projectId: await deriveAiUsageTag(ProxyKeyring.fromRoot(jwtSecret), 'project-1'),
        }),
      )}`,
    );
    expect(request.query).not.toContain('metadata_projectId');
    expect(request.query).not.toContain('gatewayId:');
    expect(request.query).not.toContain('"project-1"');
    expect(request.query).toContain(`datetime_geq: "${since.toISOString()}"`);
    expect(request.query).toContain(`datetime_lt: "${until.toISOString()}"`);
  });

  it.each([{ requests: [] }, { requests: [{ sum: { cost: 0 } }] }])(
    'accepts a valid zero-usage result $requests',
    async ({ requests }) => {
      respond(payload(requests));
      await expect(query()).resolves.toEqual({ neurons: 0 });
    },
  );

  it.each([
    null,
    {},
    { data: null },
    { data: { viewer: { accounts: [] } } },
    { data: { viewer: { accounts: {} } } },
  ])('rejects missing account data %j', async (body) => {
    respond(body);
    await expect(query()).rejects.toThrow('AI usage query returned no account data');
  });

  it.each([undefined, null, {}, false, [null, null]])(
    'rejects malformed request aggregates %j',
    async (requests) => {
      respond(payload(requests));
      await expect(query()).rejects.toThrow('AI usage query returned invalid request data');
    },
  );

  it.each([null, {}, { sum: null }, { sum: {} }])('rejects missing costs %j', async (row) => {
    respond(payload([row]));
    await expect(query()).rejects.toThrow('AI usage query returned invalid cost data');
  });

  it.each([-1, '0.000022', null, Number.MAX_VALUE])('rejects invalid cost %j', async (cost) => {
    respond(payload([{ sum: { cost } }]));
    await expect(query()).rejects.toThrow('AI usage query returned invalid cost data');
  });

  it('rejects a nonfinite cost decoded from valid JSON', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        '{"data":{"viewer":{"accounts":[{"aiGatewayRequests":[{"sum":{"cost":1e400}}]}]}}}',
      ),
    );
    await expect(query()).rejects.toThrow('AI usage query returned invalid cost data');
  });

  it.each([null, { viewer: { accounts: [{ aiGatewayRequests: [{ sum: { cost: 0.000022 } }] }] } }])(
    'rejects HTTP 200 GraphQL errors even alongside data %j',
    async (data) => {
      respond({ data, errors: [{ message: 'not authorized to access aiGatewayRequests' }] });
      await expect(query()).rejects.toThrow(
        'AI usage query failed: not authorized to access aiGatewayRequests',
      );
    },
  );

  it('retains bounded provider messages without echoed queries, credentials, or extensions', async () => {
    respond({
      errors: [
        {
          message: `not authorized ${apiToken}\nBearer unrelated-secret; query { viewer { secretQueryField } }`,
          extensions: { token: 'secret-extension-value', query: 'secret-query-value' },
        },
        { message: `rate limit exceeded ${'detail '.repeat(100)}` },
        { message: 'third error' },
        { message: 'fourth error is omitted' },
      ],
    });

    const error = await query().catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message).toContain('not authorized');
    expect(message).toContain('rate limit exceeded');
    expect(message).toContain('third error');
    expect(message).not.toMatch(/secret|private-cloudflare-token|fourth error|[\r\n]/);
    expect(message.length).toBeLessThan(650);
  });

  it.each([{ message: 'unexpected shape' }, [null], [{ message: 123 }]])(
    'rejects malformed GraphQL errors %j without reporting zero usage',
    async (errors) => {
      respond({ data: { viewer: { accounts: [{ aiGatewayRequests: [] }] } }, errors });
      await expect(query()).rejects.toThrow('AI usage query');
    },
  );

  it.each([null, []])('accepts an error-free response with errors %j', async (errors) => {
    respond({ data: { viewer: { accounts: [{ aiGatewayRequests: [] }] } }, errors });
    await expect(query()).resolves.toEqual({ neurons: 0 });
  });

  it('reports HTTP failures without exposing the response body', async () => {
    respond({ error: apiToken }, 403);
    await expect(query()).rejects.toThrow('AI usage query failed with HTTP 403');
  });

  it('reports invalid JSON without echoing the provider body', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(`invalid ${apiToken}`));
    await expect(query()).rejects.toThrow('AI usage query returned invalid JSON');
  });

  it('stops reading an answer whose body stalls after its first byte', async () => {
    let cancelled = false;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([0x7b]));
          },
          cancel() {
            cancelled = true;
          },
        }),
      ),
    );
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const settled = query().then(
      () => 'resolved',
      (error: unknown) => error as Error,
    );
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    await vi.advanceTimersByTimeAsync(60_000);
    const outcome = await Promise.race([settled, Promise.resolve('still reading')]);

    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('timed out after 60 seconds');
    expect(cancelled).toBe(true);
  });
});

describe('queryProjectAiUsage best-effort compatibility', () => {
  it.each([{}, { data: { viewer: { accounts: [] } } }, { errors: [{ message: 'unavailable' }] }])(
    'preserves the default zero fallback for unavailable data %j',
    async (body) => {
      respond(body);
      await expect(query(false)).resolves.toEqual({ neurons: 0 });
    },
  );

  it('preserves usable partial data when GraphQL also reports errors', async () => {
    respond({
      data: { viewer: { accounts: [{ aiGatewayRequests: [{ sum: { cost: 0.000022 } }] }] } },
      errors: [{ message: 'partial result' }],
    });
    await expect(query(false)).resolves.toEqual({ neurons: 2 });
  });

  it('preserves the default zero fallback for HTTP failures', async () => {
    respond({}, 503);
    await expect(query(false)).resolves.toEqual({ neurons: 0 });
  });
});

/** The number of aliased nodes in a batched AI usage query. */
function aliasCount(query: string): number {
  return query.split('aiGatewayRequestsAdaptiveGroups(').length - 1;
}

/** Answer each alias `tN` with `rows(N)`. */
function respondPerAlias(rows: (position: number) => unknown): Array<string> {
  const queries: Array<string> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const { query: text } = JSON.parse(String(init?.body)) as { query: string };
    queries.push(text);
    const account: Record<string, unknown> = {};
    for (let position = 0; position < aliasCount(text); position++) {
      account[`t${position}`] = rows(position);
    }
    return Response.json({ data: { viewer: { accounts: [account] } } });
  });
  return queries;
}

describe('account usage query bounds', () => {
  it('batches pairs into aliased requests and keeps each project total', async () => {
    let active = 0;
    let peak = 0;
    const queries = respondPerAlias((position) => [{ sum: { cost: 0.000011 * (position + 1) } }]);
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => {
        setTimeout(resolve, 1);
      });
      active--;
      return answer(url, init);
    });
    const later = new Date('2026-09-03T00:00:00.000Z');
    const intervals = Array.from({ length: 23 }, () => ({ start: since, end: until }));
    await expect(
      sumAiUsageForWindows('account-1', apiToken, 'void', jwtSecret, [
        { projectId: 'one', intervals },
        { projectId: 'empty', intervals: [] },
        { projectId: 'two', intervals: [{ start: until, end: later }, intervals[0]] },
      ]),
    ).resolves.toEqual([
      // Batches of 10: 1..10, 1..10, then 1..3 for "one" and 4..5 for "two".
      55 + 55 + 6,
      0,
      9,
    ]);
    expect(AI_USAGE_BATCH_SIZE).toBe(10);
    expect(queries.map(aliasCount)).toEqual([10, 10, 5]);
    expect(peak).toBeLessThanOrEqual(2);
    // The filters and signed tag of queryProjectAiUsage, once per alias.
    const tagOne = JSON.stringify(
      JSON.stringify({
        projectId: await deriveAiUsageTag(ProxyKeyring.fromRoot(jwtSecret), 'one'),
      }),
    );
    const tagTwo = JSON.stringify(
      JSON.stringify({
        projectId: await deriveAiUsageTag(ProxyKeyring.fromRoot(jwtSecret), 'two'),
      }),
    );
    expect(queries[0].split(`metadataRaw: ${tagOne}`)).toHaveLength(11);
    expect(queries[2].split(`metadataRaw: ${tagOne}`)).toHaveLength(4);
    expect(queries[2].split(`metadataRaw: ${tagTwo}`)).toHaveLength(3);
    expect(queries[2]).toContain(`t3: aiGatewayRequestsAdaptiveGroups(`);
    expect(queries[2]).toContain(`datetime_geq: "${until.toISOString()}"`);
    expect(queries[2]).toContain(`datetime_lt: "${later.toISOString()}"`);
    expect(queries[0]).toContain('accounts(filter: { accountTag: "account-1" })');
    expect(queries[0]).toContain('gateway: "void"');
    expect(queries[0]).toContain('limit: 1');
    expect(queries[0]).not.toContain('"one"');
  });

  it('makes no request without intervals', async () => {
    const queries = respondPerAlias(() => []);
    await expect(
      sumAiUsageForWindows('account-1', apiToken, 'void', jwtSecret, [
        { projectId: 'one', intervals: [] },
      ]),
    ).resolves.toEqual([0]);
    expect(queries).toEqual([]);
  });

  it('fails the whole sum when one alias reports a GraphQL error', async () => {
    const intervals = Array.from({ length: 25 }, () => ({ start: since, end: until }));
    let call = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      call++;
      if (call === 1) {
        return Response.json({
          data: { viewer: { accounts: [{ t0: [] }] } },
          errors: [{ message: 'not authorized to access aiGatewayRequests', path: ['t4'] }],
        });
      }
      return Response.json({ data: { viewer: { accounts: [{}] } } });
    });
    await expect(
      sumAiUsageForWindows('account-1', apiToken, 'void', jwtSecret, [
        { projectId: 'one', intervals },
      ]),
    ).rejects.toThrow('AI usage query failed: not authorized to access aiGatewayRequests');
  });

  it('aborts the request in flight when another batch fails, and reports the failure', async () => {
    const intervals = Array.from({ length: AI_USAGE_BATCH_SIZE * 2 }, () => ({
      start: since,
      end: until,
    }));
    const signals: Array<AbortSignal> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const signal = init!.signal!;
      signals.push(signal);
      if (signals.length === 1) {
        // Answers only when aborted, as a request in flight does.
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      return new Response('upstream error', { status: 500 });
    });
    await expect(
      sumAiUsageForWindows('account-1', apiToken, 'void', jwtSecret, [
        { projectId: 'one', intervals },
      ]),
    ).rejects.toThrow('AI usage query failed with HTTP 500');
    expect(signals).toHaveLength(2);
    expect(signals[0].aborted).toBe(true);
  });

  it.each([
    ['a missing alias', () => ({}), 'invalid request data'],
    [
      'two rows for an alias',
      () => ({ t0: [{ sum: { cost: 0 } }, { sum: { cost: 0 } }] }),
      'invalid request data',
    ],
    ['a bad cost', () => ({ t0: [{ sum: { cost: -1 } }] }), 'invalid cost data'],
  ])('rejects %s', async (_name, account, message) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ data: { viewer: { accounts: [account()] } } }),
    );
    await expect(
      sumAiUsageForWindows('account-1', apiToken, 'void', jwtSecret, [
        { projectId: 'one', intervals: [{ start: since, end: until }] },
      ]),
    ).rejects.toThrow(message);
  });

  it('rejects HTTP failures, missing account data and invalid JSON', async () => {
    const windows = [{ projectId: 'one', intervals: [{ start: since, end: until }] }];
    respond({ error: apiToken }, 403);
    await expect(
      sumAiUsageForWindows('account-1', apiToken, 'void', jwtSecret, windows),
    ).rejects.toThrow('AI usage query failed with HTTP 403');
    respond({ data: { viewer: { accounts: [] } } });
    await expect(
      sumAiUsageForWindows('account-1', apiToken, 'void', jwtSecret, windows),
    ).rejects.toThrow('AI usage query returned no account data');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(`invalid ${apiToken}`));
    await expect(
      sumAiUsageForWindows('account-1', apiToken, 'void', jwtSecret, windows),
    ).rejects.toThrow('AI usage query returned invalid JSON');
  });

  it('takes one GraphQL unit per request and blocks only GraphQL on a budget error', async () => {
    const spend = vi.fn(async () => {});
    const graphqlRateLimited = vi.fn(async () => ({ retryAfterSeconds: 300 }));
    const rateLimited = vi.fn(async () => ({ retryAfterSeconds: 300 }));
    const budget = {
      spend,
      graphqlRateLimited,
      rateLimited,
      checkResponse: async (response: Response) => response,
    } as unknown as ReadBudget;
    const intervals = Array.from({ length: 21 }, () => ({ start: since, end: until }));
    respondPerAlias(() => []);
    await sumAiUsageForWindows(
      'account-1',
      apiToken,
      'void',
      jwtSecret,
      [{ projectId: 'one', intervals }],
      budget,
    );
    expect(spend.mock.calls).toEqual([
      [1, 'graphql'],
      [1, 'graphql'],
      [1, 'graphql'],
    ]);

    respond({
      data: null,
      errors: [{ message: 'rate limited', extensions: { code: 'budget' } }],
    });
    const error = await sumAiUsageForWindows(
      'account-1',
      apiToken,
      'void',
      jwtSecret,
      [{ projectId: 'one', intervals: [intervals[0]] }],
      budget,
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PlatformBusyError);
    expect(graphqlRateLimited).toHaveBeenCalledTimes(1);
    expect(rateLimited).not.toHaveBeenCalled();
  });

  it('chunks ownership predicates and adds usage across chunks', async () => {
    const queries: Array<string> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      queries.push(String(init?.body));
      return Response.json({
        data: [{ blob1: 'one', requests: 3, bandwidth_bytes: 7, browser_ms: 1500 }],
      });
    });
    const windows = [
      {
        project: { id: 'one' },
        intervals: Array.from({ length: 51 }, () => ({ start: since, end: until })),
      },
    ] as never;
    await expect(
      queryBatchProjectUsageWindows('account-1', apiToken, 'void_requests', windows, true),
    ).resolves.toEqual(
      new Map([['one', { requests: 6, bandwidthBytes: 14, browserRuntimeSeconds: 4 }]]),
    );
    expect(queries).toHaveLength(2);
    // Browser Run time comes from the same rows, in double4.
    expect(queries[0]).toContain('SUM(_sample_interval * double4) as browser_ms');
    expect(queries[0].match(/blob1 =/g)).toHaveLength(50);
    expect(queries[1].match(/blob1 =/g)).toHaveLength(1);
  });
});

describe('GraphQL 429 classification', () => {
  const BUDGET = 'rate limiter budget depleted, try again after 5 minutes';
  const TOO_MANY_NODES = 'in combination, your request queries too many nodes, zones and accounts';
  const EXCESSIVE =
    'query consumed excessive resources, please try running smaller queries which consume fewer resources';

  function recordingBudget() {
    const graphqlRateLimited = vi.fn(async (seconds?: number) => ({
      retryAfterSeconds: seconds ?? 300,
    }));
    const rateLimited = vi.fn(async (seconds?: number) => ({ retryAfterSeconds: seconds ?? 300 }));
    const checkResponse = vi.fn(async (response: Response) => response);
    const budget = {
      spend: vi.fn(async () => {}),
      graphqlRateLimited,
      rateLimited,
      checkResponse,
    } as unknown as ReadBudget;
    return { budget, graphqlRateLimited, rateLimited, checkResponse };
  }

  function respond429(body: BodyInit | null, retryAfter?: string): void {
    const headers = retryAfter ? { 'Retry-After': retryAfter } : undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () => new Response(body, { status: 429, headers }),
    );
  }

  const readers = {
    batched: async (budget: ReadBudget) =>
      sumAiUsageForWindows(
        'account-1',
        apiToken,
        'void',
        jwtSecret,
        [{ projectId: 'one', intervals: [{ start: since, end: until }] }],
        budget,
      ),
    single: async (budget: ReadBudget) =>
      queryProjectAiUsage(
        'account-1',
        apiToken,
        'void',
        jwtSecret,
        'project-1',
        since,
        until,
        true,
        budget,
      ),
  };

  describe.each(Object.entries(readers))('%s request', (_name, read) => {
    it.each([
      ['the documented budget message', { data: null, errors: [{ message: BUDGET }] }],
      [
        'extensions.code budget',
        {
          data: null,
          errors: [
            { message: 'Account a has exceeded its rate limit.', extensions: { code: 'budget' } },
          ],
        },
      ],
      [
        'a budget error next to a too-large error',
        { data: null, errors: [{ message: TOO_MANY_NODES }, { message: BUDGET }] },
      ],
    ])('blocks only GraphQL reads on %s', async (_case, body) => {
      const { budget, graphqlRateLimited, rateLimited } = recordingBudget();
      respond429(JSON.stringify(body), '120');
      const error = await read(budget).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(PlatformBusyError);
      expect((error as PlatformBusyError).retryAfterSeconds).toBe(120);
      expect(graphqlRateLimited.mock.calls).toEqual([[120]]);
      expect(rateLimited).not.toHaveBeenCalled();
    });

    it.each([
      ['too many nodes', TOO_MANY_NODES],
      ['excessive resources', EXCESSIVE],
    ])('fails the read without a block on %s', async (_case, message) => {
      const { budget, graphqlRateLimited, rateLimited } = recordingBudget();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      respond429(JSON.stringify({ data: null, errors: [{ message }] }));
      const error = await read(budget).catch((caught: unknown) => caught);
      expect(error).not.toBeInstanceOf(PlatformBusyError);
      expect(String(error)).toContain('HTTP 429');
      expect(graphqlRateLimited).not.toHaveBeenCalled();
      expect(rateLimited).not.toHaveBeenCalled();
    });

    it.each([
      ['an unknown message', JSON.stringify({ errors: [{ message: 'slow down' }] })],
      [
        'a too-large error next to an unknown one',
        JSON.stringify({ errors: [{ message: EXCESSIVE }, { message: 'slow down' }] }),
      ],
      ['a REST error body', JSON.stringify({ success: false, errors: [{ code: 971 }] })],
      ['an empty errors array', JSON.stringify({ errors: [] })],
      ['a body that is not JSON', `<html>${BUDGET}</html>`],
      ['no body', null],
      [
        'a body over 16 KiB',
        JSON.stringify({ errors: [{ message: BUDGET }], padding: 'x'.repeat(17 * 1024) }),
      ],
    ])('blocks every capped read on %s', async (_case, body) => {
      const { budget, graphqlRateLimited, rateLimited } = recordingBudget();
      respond429(body);
      const error = await read(budget).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(PlatformBusyError);
      expect(rateLimited.mock.calls).toEqual([[300]]);
      expect(graphqlRateLimited).not.toHaveBeenCalled();
    });
  });

  it('blocks every capped read when a 429 body is still open after 2 s', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { budget, graphqlRateLimited, rateLimited } = recordingBudget();
    let cancelled = 0;
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`{"errors":[{"message":"${BUDGET}"`));
      },
      async cancel() {
        cancelled++;
        // A cancel that never settles must not hold the read either.
        await new Promise<never>(() => {});
      },
    });
    respond429(stalled, '120');

    const error = readers.single(budget).catch((caught: unknown) => caught);
    // The usage tag is derived with real crypto first; wait for the body deadline to be set.
    while (vi.getTimerCount() === 0) {
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    }
    await vi.advanceTimersByTimeAsync(2000);

    expect(await error).toBeInstanceOf(PlatformBusyError);
    expect(rateLimited.mock.calls).toEqual([[120]]);
    expect(graphqlRateLimited).not.toHaveBeenCalled();
    expect(cancelled).toBe(1);
  });

  it('also treats the documented budget message in a 200 answer as a GraphQL block', async () => {
    const { budget, graphqlRateLimited, rateLimited } = recordingBudget();
    respond({ data: null, errors: [{ message: BUDGET }] });
    const error = await readers.single(budget).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PlatformBusyError);
    expect(graphqlRateLimited).toHaveBeenCalledTimes(1);
    expect(rateLimited).not.toHaveBeenCalled();
  });
});
