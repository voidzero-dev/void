import { createServer } from 'node:http';
import { expect, it } from 'vite-plus/test';
import {
  listen,
  runOperation,
  temporaryDirectory,
  tokenEnv,
} from '../helpers/cloudflare-operation-process.ts';

const appId = 'app-pinned';
const base = '/client/v4/accounts/test-account/flagship/apps/' + appId;
const flag = {
  key: 'checkout',
  type: 'boolean',
  default_variation: 'off',
  variations: { off: false, on: true, alternate: true },
  enabled: true,
  rules: [{ variation: 'alternate', conditions: [{ attribute: 'plan', value: 'pro' }] }],
  description: 'Checkout cohort',
  metadata: { audited: true },
};

type Reply = { status: number; body?: unknown; location?: string };

async function apiFixture(replies: Array<Reply>) {
  const directory = temporaryDirectory('void-cf-flagship-');
  const requests: Array<{
    method: string | undefined;
    path: string | undefined;
    body: unknown;
    authorized: boolean;
  }> = [];
  const api = await listen(
    createServer(async (request, response) => {
      request.setEncoding('utf8');
      let data = '';
      for await (const part of request) {
        data += String(part);
      }
      requests.push({
        method: request.method,
        path: request.url,
        body: data ? JSON.parse(data) : undefined,
        authorized: request.headers.authorization === 'Bearer synthetic-token',
      });
      const reply = replies[requests.length - 1] ?? { status: 500 };
      response
        .writeHead(
          reply.status,
          reply.location
            ? { location: reply.location }
            : {
                'content-type': 'application/json',
              },
        )
        .end(reply.body === undefined ? '' : JSON.stringify(reply.body));
    }),
  );
  return {
    requests,
    inspect: () => runOperation(directory, { type: 'flagship.app.get', appId }, tokenEnv(api)),
    set: () =>
      runOperation(
        directory,
        {
          type: 'flagship.flag.set',
          appId,
          key: 'checkout',
          value: true,
        },
        tokenEnv(api),
      ),
  };
}

function success(result: unknown): Reply {
  return { status: 200, body: { success: true, result } };
}

it.concurrent('inspects the app on the pinned account and API origin', async () => {
  const { requests, inspect } = await apiFixture([success({ id: appId })]);
  const output = await inspect();
  expect(output.status, output.stderr).toBe(0);
  expect(JSON.parse(output.stdout)).toMatchObject({ data: appId });
  expect(requests).toEqual([{ method: 'GET', path: base, authorized: true, body: undefined }]);
});

it.concurrent.each([
  success({ id: 'another-app' }),
  success({ name: 'missing id' }),
  { status: 404 },
])('rejects a mismatched, malformed, or missing app: %j', async (reply) => {
  const { requests, inspect } = await apiFixture([reply]);
  expect((await inspect()).status).toBe(1);
  expect(requests).toHaveLength(1);
});

it.concurrent('updates only the Boolean default while preserving the editable definition', async () => {
  const updated = { ...flag, default_variation: 'on' };
  const { requests, set } = await apiFixture([success(flag), success(updated)]);
  const output = await set();
  expect(output.status, output.stderr).toBe(0);
  expect(requests).toEqual([
    { method: 'GET', path: base + '/flags/checkout', authorized: true, body: undefined },
    {
      method: 'PATCH',
      path: base + '/flags/checkout',
      authorized: true,
      body: { default_variation: 'on' },
    },
  ]);
});

it.concurrent('creates on 404, then rereads a concurrent create conflict', async () => {
  const updated = { ...flag, default_variation: 'on' };
  for (const conflict of [false, true]) {
    const replies = conflict
      ? [{ status: 404 }, { status: 409 }, success(updated)]
      : [{ status: 404 }, success(updated)];
    const { requests, set } = await apiFixture(replies);
    const output = await set();
    expect(output.status, output.stderr).toBe(0);
    expect(requests.map(({ method, path }) => [method, path])).toEqual([
      ['GET', base + '/flags/checkout'],
      ['POST', base + '/flags'],
      ...(conflict ? [['GET', base + '/flags/checkout']] : []),
    ]);
    expect(requests[1].body).toEqual({
      key: 'checkout',
      enabled: true,
      default_variation: 'on',
      rules: [],
      variations: { on: true, off: false },
    });
  }
});

it.concurrent('skips the write when the Boolean default matches', async () => {
  const { requests, set } = await apiFixture([success({ ...flag, default_variation: 'on' })]);
  const output = await set();
  expect(output.status, output.stderr).toBe(0);
  expect(requests).toHaveLength(1);
});

it.concurrent.each([
  success({ ...flag, type: 'string' }),
  success({ ...flag, variations: { off: false } }),
  { status: 403, body: { message: 'fixture may not write' } },
  { status: 500 },
  { status: 302, location: '/redirected' },
])('rejects a failed Flagship update without relaying credentials: %j', async (reply) => {
  const { requests, set } = await apiFixture([reply]);
  const output = await set();
  expect(output.status).toBe(1);
  expect(output.stdout + output.stderr).not.toContain('synthetic-token');
  expect(requests).toHaveLength(1);
});
