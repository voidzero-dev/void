import { createServer } from 'node:http';
import { text } from 'node:stream/consumers';
import type { FlagshipValue } from '@void/deploy-core';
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
  variations: { off: false, on: true },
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
      const data = await text(request);
      requests.push({
        method: request.method,
        path: request.url,
        body: data ? JSON.parse(data) : undefined,
        authorized: request.headers.authorization === 'Bearer synthetic-token',
      });
      const reply = replies[requests.length - 1] ?? { status: 500 };
      if (reply.location) {
        response.setHeader('location', reply.location);
      }
      response.writeHead(reply.status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(reply.body));
    }),
  );
  return {
    requests,
    inspect: () => runOperation(directory, { type: 'flagship.app.get', appId }, tokenEnv(api)),
    set: (value: FlagshipValue = true, replaceDefinition?: boolean) =>
      runOperation(
        directory,
        { type: 'flagship.flag.set', appId, key: 'checkout', value, replaceDefinition },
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

it.concurrent.each([success({ id: 'another-app' }), { status: 404 }])(
  'rejects a mismatched or missing app: %j',
  async (reply) => {
    const { requests, inspect } = await apiFixture([reply]);
    expect((await inspect()).status).toBe(1);
    expect(requests).toHaveLength(1);
  },
);

it.concurrent('passes provider statuses through and sends the PATCH to the pinned app', async () => {
  const { requests, set } = await apiFixture([
    { status: 404 },
    { status: 409 },
    success(flag),
    success({ ...flag, default_variation: 'on' }),
  ]);
  const output = await set();
  expect(output.status, output.stderr).toBe(0);
  expect(requests).toEqual([
    { method: 'GET', path: base + '/flags/checkout', authorized: true, body: undefined },
    { method: 'POST', path: base + '/flags', authorized: true, body: expect.any(Object) },
    { method: 'GET', path: base + '/flags/checkout', authorized: true, body: undefined },
    {
      method: 'PATCH',
      path: base + '/flags/checkout',
      authorized: true,
      body: { default_variation: 'on' },
    },
  ]);
});

it.concurrent.each([
  { status: 403, body: { message: 'fixture may not write' } },
  { status: 302, location: '/redirected' },
])('rejects a failed Flagship update without relaying credentials: %j', async (reply) => {
  const { requests, set } = await apiFixture([reply]);
  const output = await set();
  expect(output.status).toBe(1);
  expect(output.stdout + output.stderr).not.toContain('synthetic-token');
  expect(requests).toHaveLength(1);
});

it.concurrent('creates a JSON default through the direct operation subprocess', async () => {
  const value = ['large', { width: 3 }];
  const created = {
    key: 'checkout',
    type: 'json',
    variations: { v1: value },
    default_variation: 'v1',
  };
  const { requests, set } = await apiFixture([{ status: 404 }, success(created)]);
  const result = await set(value);
  expect(result.status, result.stderr).toBe(0);
  expect(requests[1]).toMatchObject({
    method: 'POST',
    path: base + '/flags',
    body: { variations: { v1: value }, default_variation: 'v1' },
  });
});

it.concurrent('requires explicit replacement to add a direct flag variation', async () => {
  const definition = { ...flag, variations: { off: false }, enabled: false, rules: [] };
  const { requests, set } = await apiFixture([
    success(definition),
    success(definition),
    success({ ...definition, default_variation: 'v1', variations: { off: false, v1: true } }),
  ]);
  expect((await set()).status).toBe(1);
  expect(requests.map(({ method }) => method)).toEqual(['GET']);
  const result = await set(true, true);
  expect(result.status, result.stderr).toBe(0);
  expect(requests.map(({ method }) => method)).toEqual(['GET', 'GET', 'PUT']);
});
