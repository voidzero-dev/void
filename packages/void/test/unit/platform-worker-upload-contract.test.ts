import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toSlash } from 'pathslash';
import { expect, it } from 'vite-plus/test';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { deployPlatformWorker } from '../../src/cli/platform-installer-workers.ts';

const VERSION = '11111111-1111-4111-8111-111111111111';

function unsignedJwt(payload: Record<string, unknown>): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode(payload)}.signature`;
}

type RecordedRequest = { authorization: string | undefined; body: string; request: string };

/**
 * Deploy a new platform Worker through the installer against a local fake API with a synthetic
 * operator credential; nothing can reach a real account. The deploy stops once the version is
 * staged, so only the guarded create and the upload run.
 */
async function deployNewPlatformWorker(input: { assets: 'none' | 'batch'; createStatus: number }) {
  const directory = await mkdtemp(join(tmpdir(), 'void-worker-upload-contract-'));
  const sessionJwt = unsignedJwt({ exp: Math.floor(Date.now() / 1000) + 3600 });
  const completionJwt = unsignedJwt({ exp: Math.floor(Date.now() / 1000) + 3600, done: true });
  const requests: Array<RecordedRequest> = [];
  const server = createServer((request, response) => {
    const url = request.url ?? '';
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
    });
    request.on('end', () => {
      requests.push({
        authorization: request.headers.authorization,
        body,
        request: `${request.method} ${url}`,
      });
      response.setHeader('Content-Type', 'application/json');
      const path = new URL(url, 'http://127.0.0.1').pathname;
      const reply = (status: number, result: unknown) => {
        response.writeHead(status);
        response.end(
          JSON.stringify(
            status < 300
              ? { success: true, errors: [], messages: [], result }
              : { success: false, errors: result, messages: [], result: null },
          ),
        );
      };
      if (request.method === 'POST' && path.endsWith('/accounts/account/workers/workers')) {
        reply(
          input.createStatus,
          input.createStatus < 300
            ? { id: 'worker-id', name: 'void-contract' }
            : [{ code: 10_013, message: 'A Worker with this name already exists.' }],
        );
      } else if (request.method === 'POST' && path.endsWith('/assets-upload-session')) {
        const { manifest } = JSON.parse(body) as { manifest: Record<string, { hash: string }> };
        reply(200, {
          jwt: sessionJwt,
          buckets: [Object.values(manifest).map((entry) => entry.hash)],
        });
      } else if (request.method === 'POST' && path.includes('/workers/assets/upload')) {
        reply(201, { jwt: completionJwt });
      } else if (request.method === 'POST' && path.endsWith('/workers/void-contract/versions')) {
        reply(200, { id: VERSION, urls: [] });
      } else {
        reply(404, [{ code: 10_007, message: 'Worker not found.' }]);
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const apiBaseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/client/v4`;
  try {
    await writeFile(
      join(directory, 'worker.mjs'),
      'export default { fetch() { return new Response("local test"); } };',
    );
    if (input.assets !== 'none') {
      await mkdir(join(directory, 'public'));
      await writeFile(join(directory, 'public', 'client.js'), 'console.log("admin");');
    }
    const config = {
      name: 'void-contract',
      account_id: 'account',
      main: toSlash(join(directory, 'worker.mjs')),
      compatibility_date: '2026-02-24',
      workers_dev: false,
      preview_urls: false,
      no_bundle: true,
      ...(input.assets === 'none'
        ? {}
        : { assets: { directory: toSlash(join(directory, 'public')) } }),
    };
    const failure = await deployPlatformWorker(config, null, {
      apiBaseUrl,
      operatorApiToken: 'operator-token',
      inspectNewWorker: async () => 'owned',
      managedRoutes: [],
      onStaged: async () => {
        throw new Error('Stopped once the version was staged.');
      },
      onTrafficPublished: async () => {},
      onUnsafeTraffic: async () => {},
      preservedRoutes: [],
      previousConfig: config,
      previousPublicEndpoints: false,
      publishCustomDomains: async () => {},
      publishRoutes: async () => {},
      retainNewWorker: async () => {},
      runner: async (operation) => {
        throw new Error(`The installer ran ${operation.type} outside the guarded create.`);
      },
      workerExisted: false,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    const trace = requests.map((entry) => entry.request).join('\n');
    return { failure, requests, sessionJwt, completionJwt, trace };
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
    await rm(directory, { recursive: true, force: true });
  }
}

const CREATE = 'POST /client/v4/accounts/account/workers/workers';

it.each(['none', 'batch'] as const)(
  'creates a new platform Worker first, then deploys its version with the operator credential (assets: %s)',
  async (assets) => {
    const { failure, requests, sessionJwt, completionJwt, trace } = await deployNewPlatformWorker({
      assets,
      createStatus: 200,
    });
    expect(String(failure), trace).toContain('Stopped once the version was staged.');
    const changes = requests.filter((entry) => !entry.request.startsWith('GET '));
    // Nothing may replace or edit an existing Worker.
    expect(
      changes.filter(({ request }) => /^(PUT|PATCH) /.test(request)),
      trace,
    ).toEqual([]);
    const upload = {
      request:
        'POST /client/v4/accounts/account/workers/workers/void-contract/versions?deploy=true',
      authorization: 'Bearer operator-token',
    };
    expect(changes, trace).toMatchObject([
      {
        request: CREATE,
        authorization: 'Bearer operator-token',
        body: expect.stringContaining('"name":"void-contract"'),
      },
      ...(assets === 'none'
        ? [upload]
        : [
            {
              request:
                'POST /client/v4/accounts/account/workers/scripts/void-contract/assets-upload-session',
              authorization: 'Bearer operator-token',
            },
            {
              request: 'POST /client/v4/accounts/account/workers/assets/upload?base64=true',
              authorization: `Bearer ${sessionJwt}`,
            },
            { ...upload, body: expect.stringContaining(completionJwt) },
          ]),
    ]);
    // Reads run with the operator credential too.
    expect(
      requests
        .filter((entry) => !entry.request.includes('/workers/assets/upload'))
        .every((entry) => entry.authorization === 'Bearer operator-token'),
      trace,
    ).toBe(true);
  },
  30_000,
);

it('refuses a Worker created concurrently and uploads no version', async () => {
  const { failure, requests, trace } = await deployNewPlatformWorker({
    assets: 'batch',
    createStatus: 409,
  });
  expect(failure, trace).toBeInstanceOf(Error);
  expect((failure as Error).message, trace).toBe(
    'platform: Worker void-contract was created concurrently (HTTP 409); no existing Worker was changed. Re-run to inspect the collision.',
  );
  expect(
    requests.filter((entry) => !entry.request.startsWith('GET ')),
    trace,
  ).toMatchObject([{ request: CREATE, authorization: 'Bearer operator-token' }]);
}, 30_000);
