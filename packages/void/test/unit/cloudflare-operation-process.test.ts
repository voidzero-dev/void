import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connect } from 'node:net';
import { join, relative } from 'node:path';
import type { Duplex } from 'node:stream';
import { getWorkerBundleDir } from '@cloudflare/build-output-utils';
import {
  cloudflareVersionMessageModule,
  cloudflareVersionMessageReference,
} from '@void/deploy-cloudflare';
import type { CloudflareOperation } from '@void/deploy-cloudflare';
import { expect, it as serialIt } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import { isVoidSecretOnlyDraft } from '../../../deploy-cloudflare/src/secret-draft.ts';
import { voidSecretDraftVersion } from '../../../deploy-cloudflare/test/secret-draft-fixture.ts';
import {
  executeCloudflareD1Sql,
  importCloudflareD1Sql,
  readCloudflareD1Migrations,
  resolveCloudflareD1Context,
} from '../../src/cli/cloudflare-operations.ts';
import {
  decodeCloudflareOperationResult,
  encodeCloudflareOperation,
} from '../../src/cli/cloudflare-process.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';
import {
  cleanups,
  listen,
  runOperation,
  systemEnv,
  temporaryDirectory,
  tokenEnv,
} from '../helpers/cloudflare-operation-process.ts';

// Each test waits for a real child process with its own directory and local API server.
// Running them concurrently overlaps those waits; every test still spawns its own process.
const it = serialIt.concurrent;

const voidVersion = JSON.parse(
  await readFile(new URL('../../package.json', import.meta.url), 'utf8'),
).version as string;
const cfVersion = JSON.parse(
  await readFile(new URL(import.meta.resolve('cf/package.json')), 'utf8'),
).version as string;

function unproxiedEnv(api: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    CF_API_TOKEN: 'synthetic-token',
    CLOUDFLARE_ACCOUNT_ID: 'test-account',
    CLOUDFLARE_API_BASE_URL: `${api}/client/v4`,
    HTTP_PROXY: '',
    HTTPS_PROXY: '',
    http_proxy: '',
    https_proxy: '',
  };
}

it.each(['apac', undefined] as const)(
  'creates R2 buckets with location hint %s through pinned cf despite a project-local CLI',
  async (locationHint) => {
    const directory = await temporaryDirectory('void-cf-r2-location-');
    const local = join(directory, 'node_modules', 'cf');
    await mkdir(local, { recursive: true });
    await writeFile(join(directory, 'package.json'), '{}');
    await writeFile(
      join(local, 'package.json'),
      JSON.stringify({ name: 'cf', version: '0.0.0', bin: { cf: 'fake.cjs' } }),
    );
    await writeFile(join(local, 'fake.cjs'), 'console.log("UNPINNED_PROJECT_CF_EXECUTED");');
    const configPath = join(directory, 'wrangler.json');
    await writeFile(
      configPath,
      JSON.stringify({ name: 'test-worker', account_id: 'test-account' }),
    );
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const api = await listen(
      createServer(async (request, response) => {
        const chunks: Array<Buffer> = [];
        for await (const chunk of request) {
          chunks.push(Buffer.from(chunk));
        }
        requests.push({
          path: request.url ?? '',
          body: JSON.parse(Buffer.concat(chunks).toString()),
        });
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({ success: true, errors: [], result: { name: 'test-storage' } }),
        );
      }),
    );
    const result = await runOperation(
      directory,
      {
        type: 'r2.bucket.create',
        name: 'test-storage',
        binding: 'STORAGE',
        configPath,
        locationHint,
      },
      tokenEnv(api),
    );
    expect(result.status, result.stderr).toBe(0);
    expect(requests).toEqual([
      {
        path: '/client/v4/accounts/test-account/r2/buckets',
        body: expect.objectContaining({
          name: 'test-storage',
          ...(locationHint ? { locationHint } : {}),
        }),
      },
    ]);
    if (!locationHint) {
      expect(requests[0].body).not.toHaveProperty('locationHint');
    }
    expect(JSON.parse(await readFile(configPath, 'utf8')).r2_buckets).toEqual([
      { binding: 'STORAGE', bucket_name: 'test-storage' },
    ]);
  },
);

it.each([
  { observability: { enabled: true } },
  { observability: { enabled: false } },
  { logpush: true },
  { logpush: false },
  { observability: { enabled: false }, logpush: false },
  { tail_consumers: [{ service: 'tail-worker' }] },
])(
  'publishes explicit Worker settings from the trigger operation: %j',
  async (settings) => {
    const directory = await temporaryDirectory('void-cf-observability-');
    const configPath = join(directory, 'wrangler.json');
    await writeFile(
      configPath,
      JSON.stringify({
        name: 'test-worker',
        workers_dev: false,
        preview_urls: false,
        ...settings,
      }),
    );
    const patches: Array<{ path: string; body: unknown; authorization?: string }> = [];
    const api = await listen(
      createServer(async (request, response) => {
        const chunks: Array<Buffer> = [];
        for await (const chunk of request) {
          chunks.push(Buffer.from(chunk));
        }
        if (request.method === 'PATCH') {
          patches.push({
            path: request.url ?? '',
            body: JSON.parse(Buffer.concat(chunks).toString()),
            authorization: request.headers.authorization,
          });
        }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            success: true,
            result: request.url?.endsWith('/workers/subdomain')
              ? { subdomain: 'fixture' }
              : { subdomain: { enabled: false, previews_enabled: false }, ...settings },
          }),
        );
      }),
    );
    const output = await runOperation(
      directory,
      {
        type: 'triggers.deploy',
        workerName: 'test-worker',
        configPath,
      },
      tokenEnv(api),
    );
    expect(output.status, output.stderr).toBe(0);
    expect(patches).toEqual([
      {
        path: '/client/v4/accounts/test-account/workers/scripts/test-worker/script-settings',
        body: settings,
        authorization: 'Bearer synthetic-token',
      },
    ]);
  },
  15_000,
);

it.each([false, true])(
  'requests immutable version source without provisioning (large=%s)',
  async (large) => {
    const directory = await temporaryDirectory('void-cf-secret-source-');
    const draft = voidSecretDraftVersion();
    if (large) {
      draft.modules[0].content_base64 = Buffer.from(
        `/* ${'x'.repeat(1024 * 1024)} */\nexport default { fetch() { return new Response("ok"); } };`,
      ).toString('base64');
    }
    const requests: Array<string> = [];
    const userAgents: Array<string | undefined> = [];
    const api = await listen(
      createServer((request, response) => {
        requests.push(request.url ?? '');
        userAgents.push(request.headers['user-agent']);
        request.resume();
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            success: true,
            errors: [],
            messages: [],
            result: large ? { ...draft, bindings: undefined } : draft,
          }),
        );
      }),
    );
    const configPath = join(directory, 'wrangler.json');
    await writeFile(
      configPath,
      JSON.stringify({ name: 'test-worker', account_id: 'test-account' }),
    );
    const output = await runOperation(
      directory,
      {
        type: 'versions.view',
        versionId: draft.id,
        includeSource: true,
        configPath,
        workerName: 'test-worker',
      },
      { ...tokenEnv(api), CLI_VERSION: 'inherited-version void/stale' },
    );
    expect(output.status, output.stderr).toBe(0);
    const result = decodeCloudflareOperationResult({
      status: 0,
      stdout: output.stdout,
      stderr: '',
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.data).toEqual(large ? { ...draft, bindings: [] } : draft);
    expect(isVoidSecretOnlyDraft(result.data as Record<string, unknown>)).toBe(!large);
    expect(requests).toEqual([
      `/client/v4/accounts/test-account/workers/workers/test-worker/versions/${draft.id}?include=modules`,
    ]);
    expect(output.stdout).not.toContain('synthetic-token');
    expect(userAgents).toEqual([`cf-cli/${cfVersion} void/${voidVersion}`]);
  },
);

it.each([undefined, false, true])(
  'sends bypassDeploymentChecks=%s through cf alongside the deployment body',
  async (bypassDeploymentChecks) => {
    const directory = await temporaryDirectory('void-cf-deployment-checks-');
    const requests: Array<{ url: string | undefined; body: unknown }> = [];
    const api = await listen(
      createServer(async (request, response) => {
        let body = '';
        for await (const chunk of request) {
          body += chunk;
        }
        requests.push({ url: request.url, body: JSON.parse(body) });
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ success: true, result: { id: 'deployment-id' } }));
      }),
    );
    const preload = join(directory, 'capture-cf.mjs');
    const callsPath = join(directory, 'calls.json');
    await writeFile(
      preload,
      `import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { writeFileSync } from 'node:fs';
const spawnSync = child.spawnSync;
child.spawnSync = (binary, args, options) => {
  writeFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args.slice(1)));
  return spawnSync(binary, args, options);
};
syncBuiltinESMExports();
`,
    );
    const versionId = '11111111-1111-4111-8111-111111111111';
    const message = 'Void automatic rollback after readiness failed.';
    const output = await runOperation(
      directory,
      {
        type: 'versions.deploy',
        workerName: 'test-worker',
        versions: [{ versionId, percentage: 100 }],
        message,
        bypassDeploymentChecks,
      },
      tokenEnv(api),
      preload,
    );
    expect(output.status, output.stderr).toBe(0);
    expect(decodeCloudflareOperationResult({ ...output, status: 0 }).status).toBe(0);
    const args = JSON.parse(await readFile(callsPath, 'utf8')) as Array<string>;
    expect(args.includes('--bypass-deployment-checks')).toBe(bypassDeploymentChecks === true);
    expect(args).toContain('--body');
    expect(requests).toEqual([
      {
        url: `/client/v4/accounts/test-account/workers/scripts/test-worker/deployments${bypassDeploymentChecks === true ? '?force=true' : ''}`,
        body: {
          strategy: 'percentage',
          versions: [{ version_id: versionId, percentage: 100 }],
          annotations: { 'workers/message': message },
        },
      },
    ]);
  },
);

it.each([200, 503])(
  'reports HTTP %i without loading the build toolchain when domain cleanup returns non-JSON',
  async (status) => {
    const directory = await temporaryDirectory('void-cf-domain-error-');
    const api = await listen(
      createServer((request, response) => {
        request.resume();
        response.statusCode = status;
        response.end('temporary upstream response');
      }),
    );
    const configPath = join(directory, 'wrangler.json');
    const preload = join(directory, 'reject-build-imports.mjs');
    await writeFile(
      preload,
      `import { registerHooks } from 'node:module';
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (['vite', '@cloudflare/build-output-utils'].includes(specifier) || specifier.endsWith('/cf-build-output.ts')) {
      throw new Error('Ancillary operations must not load the build toolchain');
    }
    return nextResolve(specifier, context);
  },
});
`,
    );
    await writeFile(
      configPath,
      JSON.stringify({ name: 'test-worker', account_id: 'test-account' }),
    );
    const output = await runOperation(
      directory,
      { type: 'triggers.clear-domains', configPath, workerName: 'test-worker' },
      tokenEnv(api),
      preload,
    );
    expect(output.status).toBe(1);
    expect(output.stderr).toContain(`HTTP ${status}`);
    expect(output.stderr).not.toContain('synthetic-token');
  },
  30_000,
);

it.each(['scheduled', 'already cleared', 'inspect', 'moved', 'missing', 'denied'] as const)(
  'clears schedules of a removed Workflow by its provider name: %s',
  async (state) => {
    const directory = await temporaryDirectory('void-workflow-schedules-');
    const requests: Array<{ method: string | undefined; url: string | undefined; body: unknown }> =
      [];
    const api = await listen(
      createServer(async (request, response) => {
        let data = '';
        for await (const chunk of request) {
          data += chunk;
        }
        requests.push({
          method: request.method,
          url: request.url,
          body: data ? JSON.parse(data) : undefined,
        });
        const missing = state === 'missing';
        const denied = state === 'denied' && request.method === 'PUT';
        response.writeHead(missing ? 404 : denied ? 403 : 200, {
          'Content-Type': 'application/json',
        });
        response.end(
          JSON.stringify({
            success: !missing && !denied,
            errors: missing ? [{ code: 10_200 }] : [],
            result: {
              name: 'previous-name',
              script_name: state === 'moved' ? 'another-worker' : 'test-worker',
              class_name: 'Job',
              schedules:
                state === 'already cleared' || request.method === 'PUT'
                  ? []
                  : [{ cron: '0 0 * * *' }],
            },
          }),
        );
      }),
    );
    const configPath = join(directory, 'wrangler.json');
    await writeFile(
      configPath,
      JSON.stringify({ name: 'test-worker', account_id: 'test-account' }),
    );
    const settings = {
      concurrency: { limit: 2 },
      limits: { steps: 10 },
      default_retention: { success_retention: '7 days' },
    };
    const output = await runOperation(
      directory,
      {
        type: 'triggers.clear-workflow-schedules',
        workerName: 'test-worker',
        workflowName: 'previous-name',
        className: 'Job',
        configPath,
        inspectOnly: state === 'inspect',
        ...settings,
      },
      tokenEnv(api),
    );
    expect(output.status, output.stderr).toBe(state === 'denied' ? 1 : 0);
    if (state === 'inspect') {
      expect(decodeCloudflareOperationResult(output).data).toBe(true);
    }
    const url = '/client/v4/accounts/test-account/workflows/previous-name';
    expect(requests).toEqual([
      { method: 'GET', url, body: undefined },
      ...(state === 'scheduled' || state === 'denied'
        ? [
            {
              method: 'PUT',
              url,
              body: { script_name: 'test-worker', class_name: 'Job', schedules: [], ...settings },
            },
          ]
        : []),
    ]);
  },
);

it.each(['clear-crons', 'clear-domains'])(
  'clears %s through the pinned account API',
  async (operation) => {
    const directory = await temporaryDirectory('void-cf-clear-crons-');
    let requested = false;
    const api = await listen(
      createServer(async (request, response) => {
        requested = true;
        expect(request.method).toBe('PUT');
        expect(request.url).toBe(
          `/client/v4/accounts/test-account/workers/scripts/test-worker/${operation === 'clear-crons' ? 'schedules' : 'domains/records'}`,
        );
        expect(request.headers.authorization).toBe('Bearer synthetic-token');
        expect(request.headers['user-agent']).toBe(`void/${voidVersion}`);
        let body = '';
        for await (const chunk of request) {
          body += chunk;
        }
        expect(JSON.parse(body)).toEqual(
          operation === 'clear-crons'
            ? []
            : {
                override_scope: true,
                override_existing_origin: false,
                override_existing_dns_record: false,
                origins: [],
              },
        );
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ success: true, result: { schedules: [] } }));
      }),
    );
    const configPath = join(directory, 'wrangler.json');
    await writeFile(
      configPath,
      JSON.stringify({ name: 'test-worker', account_id: 'test-account' }),
    );
    const output = await runOperation(
      directory,
      {
        type: `triggers.${operation}` as 'triggers.clear-crons' | 'triggers.clear-domains',
        configPath,
        workerName: 'test-worker',
      },
      tokenEnv(api),
    );
    expect(output.status, output.stderr).toBe(0);
    expect(requested).toBe(true);
  },
  30_000,
);

it.each([
  ['clear-crons', 'true'],
  ['clear-domains', 'false'],
])(
  'uses browser credentials for %s with keyring %s',
  async (operation, keyringSetting) => {
    const directory = await temporaryDirectory('void-cf-clear-crons-oauth-');
    const requests: Array<{
      method: string | undefined;
      url: string | undefined;
      authorization: string | undefined;
      body: unknown;
    }> = [];
    const api = await listen(
      createServer(async (request, response) => {
        let body = '';
        for await (const chunk of request) {
          body += chunk;
        }
        requests.push({
          method: request.method,
          url: request.url,
          authorization: request.headers.authorization,
          body: JSON.parse(body),
        });
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ success: true, result: { schedules: [] } }));
      }),
    );
    const configPath = join(directory, 'wrangler.json');
    const preload = join(directory, 'mock-cf.mjs');
    await writeFile(
      configPath,
      JSON.stringify({ name: 'test-worker', account_id: 'test-account' }),
    );
    await writeFile(
      preload,
      `import child from 'node:child_process';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
os.homedir = () => process.env.VOID_TEST_HOME;
syncBuiltinESMExports();
import { setKeyProviderFactoryForTesting } from ${JSON.stringify(import.meta.resolve('@cloudflare/workers-auth'))};
import { createCfAuth } from ${JSON.stringify(import.meta.resolve('@cloudflare/workers-auth/cf'))};
let key;
setKeyProviderFactoryForTesting(() => ({ getKey: () => key, setKey: (value) => { key = value; }, deleteKey: () => { key = undefined; }, describe: () => 'synthetic provider' }));
const logger = { debug() {}, info() {}, log() {}, warn() {}, error() {} };
const auth = createCfAuth({ logger, userAgent: 'void-test', prompt: async () => '', select: async () => '', isNoDefaultValueProvidedError: () => false });
auth.writeAuthCredentials({ oauth_token: 'synthetic-oauth-token', refresh_token: 'synthetic-refresh', expiration_time: new Date(Date.now() + 3600000).toISOString(), scopes: [] });
const credentialPath = auth.getCredentialStore().path();
child.spawnSync = (_binary, args, options) => {
  if (args[1] !== 'auth' || args[2] !== 'whoami' || options.env.CLOUDFLARE_AUTH_USE_KEYRING !== ${JSON.stringify(keyringSetting)}) {
    return { status: 1, stdout: '', stderr: 'Wrong authentication source.' };
  }
  return { status: 0, stdout: JSON.stringify({ authenticated: true, tokenValid: true, authSource: 'OAuth token from ' + credentialPath }), stderr: '' };
};
syncBuiltinESMExports();
`,
    );
    const output = await runOperation(
      directory,
      {
        type: `triggers.${operation}` as 'triggers.clear-crons' | 'triggers.clear-domains',
        configPath,
        workerName: 'test-worker',
      },
      {
        ...systemEnv,
        CI: 'true',
        CLOUDFLARE_AUTH_USE_KEYRING: keyringSetting,
        CLOUDFLARE_ACCOUNT_ID: 'test-account',
        CLOUDFLARE_API_BASE_URL: `${api}/client/v4`,
        HOME: directory,
        USERPROFILE: directory,
        XDG_CONFIG_HOME: join(directory, '.config'),
        APPDATA: join(directory, 'AppData', 'Roaming'),
        LOCALAPPDATA: join(directory, 'AppData', 'Local'),
        VOID_TEST_HOME: directory,
      },
      preload,
    );
    expect(output.status, output.stderr).toBe(0);
    expect(requests).toMatchObject([
      {
        method: 'PUT',
        url: `/client/v4/accounts/test-account/workers/scripts/test-worker/${operation === 'clear-crons' ? 'schedules' : 'domains/records'}`,
        authorization: 'Bearer synthetic-oauth-token',
      },
    ]);
  },
  30_000,
);

it('reports an absent cf session as authentication failure', async () => {
  const directory = await temporaryDirectory('void-cf-no-auth-');
  const output = await runOperation(
    directory,
    { type: 'auth.whoami' },
    {
      ...systemEnv,
      HOME: directory,
      USERPROFILE: directory,
      XDG_CONFIG_HOME: directory,
      APPDATA: directory,
      // Test absent credentials independently of host keyring support.
      CLOUDFLARE_AUTH_USE_KEYRING: 'false',
      CI: 'true',
    },
  );
  expect(output.status, output.stdout + output.stderr).toBe(1);
  expect(JSON.parse(output.stdout).data, output.stderr).toEqual({ loggedIn: false });
  expect(output.stderr).toContain('authentication is required');
}, 30_000);

/** A cf config home whose directory bindings bind `project` to `profile`, when given. */
async function cfProfileHome(profile: string | undefined) {
  const home = await temporaryDirectory('void-cf-profile-home-');
  const project = await realpath(await temporaryDirectory('void-cf-profile-project-'));
  await mkdir(join(home, 'cloudflare', 'profiles'), { recursive: true });
  await mkdir(join(home, 'cloudflare', 'config'), { recursive: true });
  await writeFile(
    join(home, 'cloudflare', 'profiles', 'directory-bindings.json'),
    JSON.stringify(profile ? { [project]: profile } : {}),
  );
  const env: NodeJS.ProcessEnv = {
    ...systemEnv,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: home,
    APPDATA: home,
    CLOUDFLARE_AUTH_USE_KEYRING: 'false',
    // Void's runner always pins the profile it resolved for the project.
    CLOUDFLARE_AUTH_PROFILE: profile ?? 'default',
  };
  return { home, project, env };
}

it.each([
  ['the profile bound to the project', 'personal'],
  ['the default profile', undefined],
] as const)(
  'signs in to %s, the one every other command uses',
  async (_, profile) => {
    // `cf auth login` writes only the default profile. A project bound to another one stayed on
    // the old user after `void cloudflare login`. The OAuth host is unreachable, so cf stops
    // right after choosing which profile to sign in, before any browser or network step.
    const { project, env } = await cfProfileHome(profile);
    const output = await runOperation(
      project,
      { type: 'auth.login' },
      { ...env, WRANGLER_AUTH_DOMAIN: '127.0.0.1:9' },
    );
    const { stderr } = decodeCloudflareOperationResult(output);
    expect(output.status, stderr).not.toBe(0);
    expect(stderr).toContain('fetch failed');
    expect(stderr).not.toContain('updates the default profile');
    expect(stderr).not.toContain('reserved profile name');
  },
  30_000,
);

it.each([
  ['the profile bound to the project', 'personal'],
  ['the default profile', undefined],
] as const)(
  'signs out of %s and keeps the other profiles',
  async (_, profile) => {
    // `cf auth logout` clears only the default profile, so a project bound to another one kept
    // deploying as that user after `void cloudflare logout` said it had signed out.
    const { home, project, env } = await cfProfileHome(profile);
    const revoked: Array<string> = [];
    const revoke = await listen(
      createServer((request, response) => {
        let body = '';
        request.on('data', (chunk: Buffer) => (body += chunk.toString()));
        request.on('end', () => {
          revoked.push(new URLSearchParams(body).get('token') ?? '');
          response.end();
        });
      }),
    );
    const token = (path: string) => join(home, 'cloudflare', 'config', path);
    const expiration = new Date(Date.now() + 3_600_000).toISOString();
    await Promise.all(
      ['default', 'personal'].map((name) =>
        writeFile(
          token(`${name}.json`),
          JSON.stringify({
            oauth_token: `synthetic-${name}-token`,
            refresh_token: `synthetic-${name}-refresh`,
            expiration_time: expiration,
          }),
        ),
      ),
    );
    const bindings = await readFile(
      join(home, 'cloudflare', 'profiles', 'directory-bindings.json'),
      'utf8',
    );

    const output = await runOperation(
      project,
      { type: 'auth.logout' },
      { ...env, WRANGLER_REVOKE_URL: `${revoke}/oauth2/revoke` },
    );

    const signedOut = profile ?? 'default';
    const kept = signedOut === 'default' ? 'personal' : 'default';
    expect(output.status, output.stderr).toBe(0);
    expect(await pathExists(token(`${signedOut}.json`)), output.stderr).toBe(false);
    expect(await pathExists(token(`${kept}.json`))).toBe(true);
    expect(revoked).toEqual([`synthetic-${signedOut}-refresh`]);
    expect(
      await readFile(join(home, 'cloudflare', 'profiles', 'directory-bindings.json'), 'utf8'),
    ).toBe(bindings);
  },
  30_000,
);

it.each([false, true])(
  'forwards the cf auth whoami failure from auth.token (Global API Key=%s)',
  async (apiKey) => {
    const directory = await temporaryDirectory('void-cf-token-whoami-');
    const preload = join(directory, 'mock-cf.mjs');
    await writeFile(
      preload,
      `import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
child.spawnSync = () => ({ status: 1, stdout: '', stderr: 'Not logged in. [code: 10000]\\n' });
syncBuiltinESMExports();
`,
    );
    const output = await runOperation(
      directory,
      { type: 'auth.token' },
      {
        ...systemEnv,
        CI: 'true',
        HOME: directory,
        USERPROFILE: directory,
        ...(apiKey
          ? { CLOUDFLARE_API_KEY: 'synthetic-key', CLOUDFLARE_EMAIL: 'a@example.test' }
          : {}),
      },
      preload,
    );
    expect(output.status, output.stderr).toBe(1);
    const decoded = decodeCloudflareOperationResult(output);
    expect(decoded.stderr).toContain(
      'cf auth whoami exited with code 1.\nNot logged in. [code: 10000]',
    );
    expect(decoded.data).toEqual(apiKey ? { type: 'api_key' } : undefined);
  },
  30_000,
);

it('discovers KV namespaces beyond the first cf API page', async () => {
  const directory = await temporaryDirectory('void-cf-kv-pages-');
  const requestedPages: Array<number> = [];
  const namespaces = Array.from({ length: 100 }, (_, index) => ({
    id: (index + 1).toString(16).padStart(32, '0'),
    title: `other-${index}`,
  }));
  const target = { id: 'f'.repeat(32), title: 'existing-void-kv' };
  const api = await listen(
    createServer((request, response) => {
      const url = new URL(request.url ?? '', 'http://127.0.0.1');
      expect(url.pathname).toBe('/client/v4/accounts/test-account/storage/kv/namespaces');
      expect(url.searchParams.get('per_page')).toBe('100');
      expect(url.searchParams.get('order')).toBe('id');
      expect(url.searchParams.get('direction')).toBe('asc');
      const page = Number(url.searchParams.get('page'));
      requestedPages.push(page);
      response.setHeader('Content-Type', 'application/json');
      response.end(
        JSON.stringify({
          success: true,
          errors: [],
          messages: [],
          result: page === 1 ? namespaces : page === 2 ? [target] : [],
        }),
      );
    }),
  );
  const configPath = join(directory, 'wrangler.json');
  await writeFile(configPath, JSON.stringify({ account_id: 'test-account' }));
  const output = await runOperation(
    directory,
    { type: 'kv.namespace.list', configPath },
    tokenEnv(api, 'CF_API_TOKEN'),
  );
  expect(output.status, output.stderr).toBe(0);
  expect(JSON.parse(output.stdout).data).toEqual([...namespaces, target]);
  expect(requestedPages).toEqual([1, 2]);
}, 30_000);

it('finds existing Queues beyond the first cf API page', async () => {
  const directory = await temporaryDirectory('void-cf-queue-pages-');
  const requestedPages: Array<number> = [];
  const api = await listen(
    createServer((request, response) => {
      const url = new URL(request.url ?? '', 'http://127.0.0.1');
      expect(url.pathname).toBe('/client/v4/accounts/test-account/queues');
      const page = Number(url.searchParams.get('page'));
      requestedPages.push(page);
      response.setHeader('Content-Type', 'application/json');
      response.end(
        JSON.stringify({
          success: true,
          result: [
            page === 1
              ? { queue_id: 'first-queue', queue_name: 'another-queue' }
              : { queue_id: 'target-queue', queue_name: 'existing-void-queue' },
          ],
          result_info: { page, per_page: 1, total_pages: 2, total_count: 2 },
        }),
      );
    }),
  );
  const configPath = join(directory, 'wrangler.json');
  await writeFile(configPath, JSON.stringify({ account_id: 'test-account' }));
  const output = await runOperation(
    directory,
    { type: 'queues.info', name: 'existing-void-queue', configPath },
    tokenEnv(api, 'CF_API_TOKEN'),
  );
  expect(output.status, output.stderr).toBe(0);
  expect(JSON.parse(output.stdout).data).toMatchObject({ name: 'existing-void-queue' });
  expect(requestedPages).toEqual([1, 2]);
}, 30_000);

it.each([
  {
    label: 'Worker and HTTP pull consumers',
    queue: {
      consumers: [
        { type: 'worker', script_name: 'app-production', consumer_id: 'one' },
        { type: 'http_pull', consumer_id: 'two' },
      ],
      consumers_total_count: 2,
    },
    consumers: ['app-production', null],
  },
  { label: 'no consumer', queue: { consumers: [], consumers_total_count: 0 }, consumers: [] },
  {
    label: 'an incomplete consumer list',
    queue: { consumers: [], consumers_total_count: 1 },
    consumers: undefined,
  },
  { label: 'no consumer list', queue: {}, consumers: undefined },
  {
    label: 'a legacy script field',
    queue: { consumers: [{ type: 'worker', script: 'app' }], consumers_total_count: 1 },
    consumers: ['app'],
  },
  {
    label: 'a Worker consumer without a name',
    queue: { consumers: [{ type: 'worker', script_name: '' }], consumers_total_count: 1 },
    consumers: undefined,
  },
  {
    label: 'two different Worker names on one consumer',
    queue: {
      consumers: [{ type: 'worker', script_name: 'app', script: 'other' }],
      consumers_total_count: 1,
    },
    consumers: undefined,
  },
  {
    label: 'a consumer of an unknown type',
    queue: { consumers: [{ type: 'other' }], consumers_total_count: 1 },
    consumers: undefined,
  },
])(
  'reports a queue with $label',
  async ({ queue, consumers }) => {
    const directory = await temporaryDirectory('void-cf-queue-consumers-');
    const api = await listen(
      createServer((_request, response) => {
        response.setHeader('Content-Type', 'application/json');
        response.end(
          JSON.stringify({
            success: true,
            result: [{ queue_id: 'queue-id', queue_name: 'jobs', ...queue }],
            result_info: { page: 1, per_page: 1, total_pages: 1, total_count: 1 },
          }),
        );
      }),
    );
    const configPath = join(directory, 'wrangler.json');
    await writeFile(configPath, JSON.stringify({ account_id: 'test-account' }));
    const output = await runOperation(
      directory,
      { type: 'queues.info', name: 'jobs', configPath },
      tokenEnv(api, 'CF_API_TOKEN'),
    );
    expect(output.status, output.stderr).toBe(0);
    // Without a complete list the field is left out; only queue naming needs it.
    expect(JSON.parse(output.stdout).data).toEqual({
      id: 'queue-id',
      name: 'jobs',
      ...(consumers ? { consumers } : {}),
    });
  },
  30_000,
);

it.each([
  {
    label: 'Cloudflare script_name',
    consumers: [{ script_name: 'test-worker', consumer_id: 'owned-consumer', type: 'worker' }],
    deleted: ['owned-consumer'],
    status: 0,
  },
  {
    label: 'matching legacy alias',
    consumers: [
      { script_name: 'test-worker', script: 'test-worker', consumer_id: 'owned-consumer' },
    ],
    deleted: ['owned-consumer'],
    status: 0,
  },
  {
    label: 'foreign Worker and HTTP pull consumers',
    consumers: [
      { script_name: 'other-worker', consumer_id: 'foreign-consumer', type: 'worker' },
      { consumer_id: 'pull-consumer', type: 'http_pull' },
    ],
    deleted: [],
    status: 0,
  },
  {
    label: 'conflicting aliases',
    consumers: [
      { script_name: 'other-worker', script: 'test-worker', consumer_id: 'foreign-consumer' },
    ],
    deleted: [],
    status: 1,
  },
  {
    label: 'missing Worker identity',
    consumers: [{ consumer_id: 'unknown-consumer', type: 'worker' }],
    deleted: [],
    status: 1,
  },
  {
    label: 'null Worker identity',
    consumers: [{ script_name: null, consumer_id: 'unknown-consumer' }],
    deleted: [],
    status: 1,
  },
  {
    label: 'missing consumer ID',
    consumers: [{ script_name: 'test-worker', type: 'worker' }],
    deleted: [],
    status: 1,
  },
  {
    label: 'duplicate owned consumers',
    consumers: [
      { script_name: 'test-worker', consumer_id: 'first-consumer', type: 'worker' },
      { script_name: 'test-worker', consumer_id: 'second-consumer', type: 'worker' },
    ],
    deleted: [],
    status: 1,
  },
  {
    label: 'option-shaped consumer ID',
    consumers: [{ script_name: 'test-worker', consumer_id: '--help', type: 'worker' }],
    deleted: [],
    status: 1,
  },
])(
  'cleans up Queue consumers using verified identities: $label',
  async ({ consumers, deleted, status }) => {
    const directory = await temporaryDirectory('void-cf-queue-cleanup-');
    const deletes: Array<string> = [];
    const api = await listen(
      createServer((request, response) => {
        const url = new URL(request.url ?? '', 'http://127.0.0.1');
        request.resume();
        response.setHeader('Content-Type', 'application/json');
        const queuePath = '/client/v4/accounts/test-account/queues';
        if (request.method === 'GET' && url.pathname === queuePath) {
          response.end(
            JSON.stringify({
              success: true,
              result: [{ queue_id: 'queue-id', queue_name: 'existing-queue' }],
              result_info: { page: 1, total_pages: 1 },
            }),
          );
        } else if (request.method === 'GET' && url.pathname === `${queuePath}/queue-id/consumers`) {
          response.end(JSON.stringify({ success: true, result: consumers }));
        } else if (
          request.method === 'DELETE' &&
          url.pathname.startsWith(`${queuePath}/queue-id/consumers/`)
        ) {
          deletes.push(url.pathname.split('/').at(-1)!);
          response.end(JSON.stringify({ success: true, result: {} }));
        } else {
          response.statusCode = 400;
          response.end(
            JSON.stringify({ success: false, errors: [{ message: 'Unexpected request' }] }),
          );
        }
      }),
    );
    const configPath = join(directory, 'wrangler.json');
    await writeFile(
      configPath,
      JSON.stringify({ account_id: 'test-account', name: 'test-worker' }),
    );
    const output = await runOperation(
      directory,
      {
        type: 'queues.consumer.remove',
        queueName: 'existing-queue',
        workerName: 'test-worker',
        configPath,
      },
      tokenEnv(api, 'CF_API_TOKEN'),
    );
    expect(output.status, output.stderr).toBe(status);
    expect(deletes).toEqual(deleted);
    expect(output.stderr).not.toContain('synthetic-token');
  },
  30_000,
);

it('preserves D1 query results and accepts the CF token alias', async () => {
  const directory = await temporaryDirectory('void-cf-d1-contract-');
  const requests: Array<{ method: string; path: string; authorization: string | undefined }> = [];
  const api = await listen(
    createServer((request, response) => {
      requests.push({
        method: request.method ?? '',
        path: request.url ?? '',
        authorization: request.headers.authorization,
      });
      request.resume();
      response.setHeader('Content-Type', 'application/json');
      response.end(
        JSON.stringify({
          success: true,
          errors: [],
          messages: [],
          result: [{ results: [{ name: '0001_setup.sql' }], success: true, meta: {} }],
        }),
      );
    }),
  );
  const configPath = join(directory, 'wrangler.json');
  await writeFile(
    configPath,
    JSON.stringify({
      account_id: 'test-account',
      d1_databases: [{ binding: 'DB', database_id: 'test-database' }],
    }),
  );
  const output = await runOperation(
    directory,
    { type: 'd1.execute', database: 'DB', sql: 'SELECT name FROM d1_migrations', configPath },
    tokenEnv(api, 'CF_API_TOKEN'),
  );
  expect(output.status, output.stderr).toBe(0);
  expect(JSON.parse(output.stdout).data).toEqual([
    { results: [{ name: '0001_setup.sql' }], success: true, meta: {} },
  ]);
  expect(requests).toEqual([
    {
      method: 'POST',
      path: '/client/v4/accounts/test-account/d1/database/test-database/query',
      authorization: 'Bearer synthetic-token',
    },
  ]);
}, 30_000);

it('sends D1 SQL that starts with a comment to the query API', async () => {
  const directory = await temporaryDirectory('void-cf-d1-comment-sql-');
  const bodies: Array<unknown> = [];
  const api = await listen(
    createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) {
        body += chunk;
      }
      bodies.push(JSON.parse(body));
      response.setHeader('Content-Type', 'application/json');
      response.end(
        JSON.stringify({
          success: true,
          errors: [],
          messages: [],
          result: [{ results: [], success: true, meta: {} }],
        }),
      );
    }),
  );
  const configPath = join(directory, 'wrangler.json');
  await writeFile(
    configPath,
    JSON.stringify({
      account_id: 'test-account',
      d1_databases: [{ binding: 'DB', database_id: 'test-database' }],
    }),
  );
  const sql = '-- leading comment\nSELECT 1;';
  const output = await runOperation(
    directory,
    { type: 'd1.execute', database: 'DB', sql, configPath },
    tokenEnv(api, 'CF_API_TOKEN'),
  );
  expect(output.status, output.stderr).toBe(0);
  expect(bodies).toEqual([{ sql }]);
}, 30_000);

it('sends a CRLF D1 SQL file to the query API with LF outside quoted values', async () => {
  const directory = await temporaryDirectory('void-cf-d1-crlf-sql-');
  const bodies: Array<unknown> = [];
  const api = await listen(
    createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) {
        body += chunk;
      }
      bodies.push(JSON.parse(body));
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ success: true, result: [{ results: [], success: true }] }));
    }),
  );
  const configPath = join(directory, 'wrangler.json');
  await writeFile(
    configPath,
    JSON.stringify({
      account_id: 'test-account',
      d1_databases: [{ binding: 'DB', database_id: 'test-database' }],
    }),
  );
  const file = join(directory, 'trigger.sql');
  await writeFile(
    file,
    "CREATE TRIGGER trg BEFORE DELETE ON probe_z\r\nBEGIN\r\n  SELECT RAISE(ABORT, 'no\r\nchange');\r\nEND;\r\n",
  );
  const output = await runOperation(
    directory,
    { type: 'd1.execute', database: 'DB', file, configPath },
    tokenEnv(api),
  );
  expect(output.status, output.stderr).toBe(0);
  expect(bodies).toEqual([
    {
      sql: "CREATE TRIGGER trg BEFORE DELETE ON probe_z\nBEGIN\n  SELECT RAISE(ABORT, 'no\r\nchange');\nEND;\n",
    },
  ]);
}, 30_000);

it('preserves rows from large D1 queries without importing or exceeding argv limits', async () => {
  const directory = await temporaryDirectory('void-cf-d1-large-query-');
  const sql = '/*' + 'synthetic comment '.repeat(150_000) + '*/ SELECT 42 AS answer;';
  const requests: Array<{ url: string | undefined; body: unknown }> = [];
  const api = await listen(
    createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) {
        body += chunk;
      }
      requests.push({ url: request.url, body: JSON.parse(body) });
      response.setHeader('Content-Type', 'application/json');
      response.end(
        JSON.stringify({ success: true, result: [{ success: true, results: [{ answer: 42 }] }] }),
      );
    }),
  );
  await writeFile(
    join(directory, 'wrangler.json'),
    JSON.stringify({
      name: 'test-worker',
      account_id: 'test-account',
      d1_databases: [{ binding: 'DB', database_id: 'test-database' }],
    }),
  );
  const context = resolveCloudflareD1Context(directory, 'DB', async (operation) =>
    decodeCloudflareOperationResult(await runOperation(directory, operation, tokenEnv(api))),
  );
  await expect(executeCloudflareD1Sql(context, sql)).resolves.toEqual([{ answer: 42 }]);
  expect(requests).toEqual([
    { url: '/client/v4/accounts/test-account/d1/database/test-database/query', body: { sql } },
  ]);
}, 30_000);

it('treats a missing D1 migration table as no applied migrations', async () => {
  const directory = await temporaryDirectory('void-cf-d1-missing-table-');
  const api = await listen(
    createServer((request, response) => {
      request.resume();
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          success: false,
          errors: [{ code: 7500, message: 'no such table: d1_migrations' }],
        }),
      );
    }),
  );
  await writeFile(
    join(directory, 'wrangler.json'),
    JSON.stringify({
      name: 'test-worker',
      account_id: 'test-account',
      d1_databases: [{ binding: 'DB', database_id: 'test-database' }],
    }),
  );
  const context = resolveCloudflareD1Context(directory, 'DB', async (operation) =>
    decodeCloudflareOperationResult(await runOperation(directory, operation, tokenEnv(api))),
  );
  await expect(readCloudflareD1Migrations(context)).resolves.toEqual([]);
});

it.each([true, false])('creates Hyperdrive through the API (accepted=%s)', async (accepted) => {
  const directory = await temporaryDirectory('void-cf-hyperdrive-create-');
  const configPath = join(directory, 'wrangler.json');
  await writeFile(configPath, JSON.stringify({ account_id: 'test-account' }));
  const password = 'synthetic-password';
  const requests: Array<unknown> = [];
  const api = await listen(
    createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) {
        body += chunk;
      }
      requests.push({
        method: request.method,
        path: request.url,
        authorization: request.headers.authorization,
        body: JSON.parse(body),
      });
      response.writeHead(accepted ? 201 : 400, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify(
          accepted
            ? { success: true, result: { id: 'test-hyperdrive' } }
            : { success: false, errors: [{ message: `Rejected password: ${password}` }] },
        ),
      );
    }),
  );
  const result = await runOperation(
    directory,
    { type: 'hyperdrive.create', name: 'test-config', binding: 'DB', configPath },
    tokenEnv(api),
    undefined,
    `postgres://user:${password}@database.example.test/test-db`,
  );
  expect(requests).toEqual([
    {
      method: 'POST',
      path: '/client/v4/accounts/test-account/hyperdrive/configs',
      authorization: 'Bearer synthetic-token',
      body: {
        name: 'test-config',
        origin: {
          host: 'database.example.test',
          port: 5432,
          database: 'test-db',
          scheme: 'postgres',
          user: 'user',
          password,
        },
      },
    },
  ]);
  expect(result.status, result.stderr).toBe(accepted ? 0 : 1);
  expect(result.stdout + result.stderr).not.toContain(password);
  expect(JSON.parse(await readFile(configPath, 'utf8')).hyperdrive).toEqual(
    accepted ? [{ binding: 'DB', id: 'test-hyperdrive' }] : undefined,
  );
});

it('imports large D1 SQL without putting its contents in process arguments', async () => {
  const directory = await temporaryDirectory('void-cf-d1-large-sql-');
  const sql = "INSERT INTO messages (text) VALUES ('" + 'synthetic data '.repeat(40) + "');\n";
  const contents = sql.repeat(4096);
  const etag = createHash('md5').update(contents).digest('hex');
  let uploaded = '';
  let uploadAuthorization: string | undefined;
  const upload = await listen(
    createServer(async (request, response) => {
      uploadAuthorization = request.headers.authorization;
      for await (const chunk of request) {
        uploaded += chunk;
      }
      response.setHeader('etag', '"' + etag + '"');
      response.end();
    }),
  );
  const requests: Array<unknown> = [];
  const api = await listen(
    createServer(async (request, response) => {
      expect(request.url).toBe('/client/v4/accounts/test-account/d1/database/test-database/import');
      expect(request.headers.authorization).toBe('Bearer synthetic-token');
      let body = '';
      for await (const chunk of request) {
        body += chunk;
      }
      const input = JSON.parse(body);
      requests.push(input);
      const result =
        input.action === 'init'
          ? { filename: 'upload.sql', upload_url: upload + '/upload' }
          : input.action === 'ingest'
            ? { success: true, at_bookmark: 'import-bookmark', status: 'active' }
            : { success: true, status: 'complete', result: { num_queries: 4096 } };
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ success: true, result }));
    }),
  );
  const configPath = join(directory, 'wrangler.json');
  await writeFile(
    configPath,
    JSON.stringify({
      name: 'test-worker',
      account_id: 'test-account',
      d1_databases: [{ binding: 'DB', database_id: 'test-database' }],
    }),
  );
  const context = resolveCloudflareD1Context(directory, 'DB', async (operation) =>
    decodeCloudflareOperationResult(await runOperation(directory, operation, tokenEnv(api))),
  );
  await expect(importCloudflareD1Sql(context, contents)).resolves.toBeUndefined();
  expect(uploaded).toBe(contents);
  expect(uploadAuthorization).toBeUndefined();
  expect(requests).toEqual([
    { action: 'init', etag },
    { action: 'ingest', etag, filename: 'upload.sql' },
    { action: 'poll', current_bookmark: 'import-bookmark' },
  ]);
}, 30_000);

it('uses the configured HTTP proxy for D1 query requests', async () => {
  const directory = await temporaryDirectory('void-cf-resource-proxy-');
  let proxied = 0;
  let queried = 0;
  const api = await listen(
    createServer((request, response) => {
      queried++;
      expect(request.url).toBe('/client/v4/accounts/test-account/d1/database/test-database/query');
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ success: true, result: [{ results: [], success: true }] }));
    }),
  );
  const proxy = createServer((request, response) => {
    proxied++;
    const upstream = httpRequest(
      request.url!,
      { method: request.method, headers: request.headers },
      (upstreamResponse) => {
        response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
        upstreamResponse.pipe(response);
      },
    );
    request.pipe(upstream);
    upstream.on('error', () => response.destroy());
  });
  proxy.on('connect', (request, socket, head) => {
    proxied++;
    const [host, port] = request.url!.split(':');
    const upstream = connect(Number(port), host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) {
        upstream.write(head);
      }
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
  });
  const proxyUrl = await listen(proxy);
  const configPath = join(directory, 'wrangler.json');
  await writeFile(
    configPath,
    JSON.stringify({
      account_id: 'test-account',
      d1_databases: [{ binding: 'DB', database_id: 'test-database' }],
    }),
  );
  const output = await runOperation(
    directory,
    { type: 'd1.execute', database: 'DB', sql: 'SELECT 1', configPath },
    {
      ...process.env,
      CF_API_TOKEN: 'synthetic-token',
      CLOUDFLARE_ACCOUNT_ID: 'test-account',
      CLOUDFLARE_API_BASE_URL: `${api}/client/v4`,
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: '',
      NO_PROXY: '',
    },
  );
  expect(output.status, output.stderr).toBe(0);
  expect(queried).toBe(1);
  expect(proxied).toBe(1);
}, 30_000);

it.each([401, 403, 404, 503])(
  'stops a prebuilt platform upload before cf can provision an unavailable R2 bucket (HTTP %s)',
  async (status) => {
    const directory = await temporaryDirectory('void-cf-platform-r2-preflight-');
    const requests: Array<string> = [];
    const api = await listen(
      createServer((request, response) => {
        requests.push(`${request.method} ${request.url}`);
        response.statusCode = status;
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ success: false, errors: [{ code: 10_006 }] }));
      }),
    );
    const configPath = join(directory, 'wrangler.json');
    await writeFile(
      join(directory, 'index.js'),
      'export default { fetch() { return new Response("ok") } };',
    );
    await writeFile(
      configPath,
      JSON.stringify({
        name: 'test-worker',
        account_id: 'test-account',
        compatibility_date: '2026-09-29',
        main: 'index.js',
        no_bundle: true,
        r2_buckets: [{ binding: 'ASSETS', bucket_name: 'missing-bucket' }],
      }),
    );
    const output = await runOperation(
      directory,
      { type: 'versions.upload', configPath },
      unproxiedEnv(api),
    );
    expect(output.status).toBe(1);
    expect(output.stderr).toContain('refusing automatic provisioning');
    expect(output.stderr).toContain(`HTTP ${status}`);
    expect(requests).toEqual(['GET /client/v4/accounts/test-account/r2/buckets/missing-bucket']);
  },
  30_000,
);

it.each(['ordinary', 'versions.upload', 'worker.deploy'] as const)(
  'allows a prebuilt %s upload and scopes installation attribution to the cf child',
  async (uploadType) => {
    const directory = await temporaryDirectory('void-cf-platform-resource-preflight-');
    const requests: Array<string> = [];
    const jurisdictions: Array<string | undefined> = [];
    const api = await listen(
      createServer((request, response) => {
        const path = request.url ?? '';
        requests.push(`${request.method} ${path}`);
        if (path.includes('/r2/buckets/')) {
          jurisdictions.push(request.headers['cf-r2-jurisdiction'] as string | undefined);
        }
        response.setHeader('Content-Type', 'application/json');
        response.end(
          JSON.stringify({
            success: true,
            result:
              path.endsWith('/queues') || path.includes('/queues?page=')
                ? [{ queue_id: 'queue-id', queue_name: 'existing-queue' }]
                : {},
            ...(path.includes('/queues?page=') ? { result_info: { page: 1, total_pages: 1 } } : {}),
          }),
        );
      }),
    );
    const configPath = join(directory, 'wrangler.json');
    await writeFile(
      join(directory, 'index.js'),
      'export default { fetch() { return new Response("ok") } };',
    );
    await writeFile(
      configPath,
      JSON.stringify({
        name: 'test-worker',
        account_id: 'test-account',
        compatibility_date: '2026-09-29',
        main: 'index.js',
        no_bundle: true,
        r2_buckets: [{ binding: 'ASSETS', bucket_name: 'existing-bucket', jurisdiction: 'eu' }],
        queues: { producers: [{ binding: 'JOBS', queue: 'existing-queue' }] },
        dispatch_namespaces: [{ binding: 'DISPATCH', namespace: 'existing-namespace' }],
        ...(uploadType === 'ordinary'
          ? {}
          : {
              vars: {
                PLATFORM_VERSION: '0.27.0',
                PLATFORM_OWNERSHIP_MARKER: JSON.stringify({
                  schemaVersion: 1,
                  accountId: 'test-account',
                  installationId: 'installation-one',
                  ownershipNonce: 'private-ownership-proof',
                  resourceId: 'test-worker',
                  resourceName: 'test-worker',
                  resourceKey: 'api-worker',
                  resourceKind: 'worker',
                }),
              },
            }),
      }),
    );
    const message = 'void:' + JSON.stringify({ schema: 1, migrations: ['例'.repeat(50_000)] });
    const reference = cloudflareVersionMessageReference(message)!;
    const name = cloudflareVersionMessageModule(reference);
    const preload = join(directory, 'mock-version-upload.mjs');
    await writeFile(
      preload,
      `import child from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const actualSpawnSync=child.spawnSync;
child.spawnSync = (binary, args, options) => {
  if(args.slice(1,4).join(' ') !== 'workers versions create' && args[1] !== 'deploy') return actualSpawnSync(binary,args,options);
  if (args.includes('--message=' + ${JSON.stringify(reference)})) {
    const bundle = join(options.cwd, ${JSON.stringify(relative(directory, getWorkerBundleDir(directory)))});
    writeFileSync(${JSON.stringify(join(directory, 'recovery.txt'))}, readFileSync(join(bundle, ${JSON.stringify(name)})));
  }
  writeFileSync(${JSON.stringify(join(directory, 'upload-environment.json'))}, JSON.stringify({version:options.env.CLI_VERSION,telemetry:options.env.CF_SEND_TELEMETRY}));
  return ${
    uploadType === 'worker.deploy'
      ? // cf 1.0.0-beta.21 and later print the uploaded version on stderr.
        String.raw`{ status:0, stdout:'', stderr:'│  Current Version ID: 11111111-1111-4111-8111-111111111111\n' }`
      : "{ status:0, stdout:JSON.stringify({id:'11111111-1111-4111-8111-111111111111'}), stderr:'' }"
  };
};
syncBuiltinESMExports();`,
    );
    using files = new DisposableStack();
    const args = encodeCloudflareOperation(
      {
        type: uploadType === 'ordinary' ? 'versions.upload' : uploadType,
        configPath,
        ...(uploadType !== 'ordinary' && { message }),
      },
      files,
    );
    const output = await runOperation(directory, args, unproxiedEnv(api), preload);
    expect(output.status, output.stderr).toBe(0);
    if (uploadType !== 'ordinary') {
      expect(await readFile(join(directory, 'recovery.txt'), 'utf8')).toBe(message);
    }
    expect(JSON.parse(output.stdout).data).toEqual({
      versionId: '11111111-1111-4111-8111-111111111111',
    });
    expect(requests).toEqual([
      'GET /client/v4/accounts/test-account/r2/buckets/existing-bucket',
      'GET /client/v4/accounts/test-account/workers/dispatch/namespaces/existing-namespace',
      'GET /client/v4/accounts/test-account/queues?page=1',
    ]);
    expect(jurisdictions).toEqual(['eu']);
    const uploadEnvironment = JSON.parse(
      await readFile(join(directory, 'upload-environment.json'), 'utf8'),
    );
    expect(uploadEnvironment).toEqual({
      version:
        cfVersion +
        ' void/' +
        voidVersion +
        (uploadType === 'ordinary'
          ? ''
          : ' void-platform-install/0.27.0 void-role/api-worker void-installation/installation-one'),
      telemetry: 'false',
    });
    expect(JSON.stringify(uploadEnvironment)).not.toContain('private-ownership-proof');
  },
  30_000,
);

it.each([
  { label: 'uppercase proxy variables', lowercase: false, bypass: false, authenticated: false },
  { label: 'lowercase proxy variables', lowercase: true, bypass: false, authenticated: false },
  { label: 'NO_PROXY bypass', lowercase: false, bypass: true, authenticated: false },
  { label: 'no_proxy bypass', lowercase: true, bypass: true, authenticated: false },
  { label: 'authenticated proxy', lowercase: false, bypass: false, authenticated: true },
])(
  'inspects existing Worker versions with $label',
  async ({ lowercase, bypass, authenticated }) => {
    const directory = await temporaryDirectory('void-cf-proxy-contract-');
    const versionId = '11111111-1111-4111-8111-111111111111';
    let proxied = 0;
    let inspected = 0;
    const proxyAuthorizations: Array<string | undefined> = [];
    // Node passes only one case variant of each environment key on Windows.
    // Clear inherited variants so the lowercase case does not lose to an empty uppercase value.
    const proxyEnvironment = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) =>
          !['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_USE_ENV_PROXY'].includes(
            key.toUpperCase(),
          ),
      ),
    );
    const api = await listen(
      createServer((request, response) => {
        inspected++;
        expect(request.headers.authorization).toBe('Bearer synthetic-token');
        expect(request.headers['proxy-authorization']).toBeUndefined();
        expect(request.url).toBe(
          `/client/v4/accounts/test-account/workers/scripts/test-worker/versions/${versionId}`,
        );
        response.setHeader('Content-Type', 'application/json');
        response.end(
          JSON.stringify({
            success: true,
            result: {
              resources: { bindings: [], script: { handlers: ['fetch'] }, script_runtime: {} },
            },
          }),
        );
      }),
    );
    const proxy = createServer((request, response) => {
      proxied++;
      proxyAuthorizations.push(request.headers['proxy-authorization']);
      const { 'proxy-authorization': _proxyAuthorization, ...headers } = request.headers;
      const upstream = httpRequest(
        new URL(request.url!),
        { method: request.method, headers },
        (upstreamResponse) => {
          response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
          upstreamResponse.pipe(response);
        },
      );
      upstream.on('error', () => response.destroy());
      request.pipe(upstream);
    });
    proxy.on('connect', (request, socket, head) => {
      proxied++;
      proxyAuthorizations.push(request.headers['proxy-authorization']);
      const [host, port] = request.url!.split(':');
      const upstream = connect(Number(port), host, () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) {
          upstream.write(head);
        }
        socket.pipe(upstream).pipe(socket);
      });
      upstream.on('error', () => socket.destroy());
    });
    const proxyOrigin = await listen(proxy);
    const proxyUrl = authenticated
      ? proxyOrigin.replace('http://', 'http://proxy-user:proxy-pass@')
      : proxyOrigin;
    const configPath = join(directory, 'wrangler.json');
    const preload = join(directory, 'mock-cf.mjs');
    await writeFile(
      configPath,
      JSON.stringify({ name: 'test-worker', account_id: 'test-account' }),
    );
    await writeFile(
      preload,
      `import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
child.spawnSync = () => ({ status: 0, stdout: JSON.stringify({ id: '${versionId}', bindings: [] }), stderr: '' });
syncBuiltinESMExports();
`,
    );
    const output = await runOperation(
      directory,
      { type: 'versions.view', versionId, configPath },
      {
        ...proxyEnvironment,
        CLOUDFLARE_ACCOUNT_ID: 'test-account',
        CLOUDFLARE_API_TOKEN: 'synthetic-token',
        CLOUDFLARE_API_BASE_URL: `${api}/client/v4`,
        [lowercase ? 'http_proxy' : 'HTTP_PROXY']: proxyUrl,
        [lowercase ? 'no_proxy' : 'NO_PROXY']: bypass ? '127.0.0.1' : '',
        NODE_USE_ENV_PROXY: '',
      },
      preload,
    );
    expect(output.status, output.stderr).toBe(0);
    expect(JSON.parse(output.stdout).data.resources.bindings).toEqual([]);
    expect(proxied).toBe(bypass ? 0 : 1);
    expect(proxyAuthorizations).toEqual(
      bypass
        ? []
        : [
            authenticated
              ? `Basic ${Buffer.from('proxy-user:proxy-pass').toString('base64')}`
              : undefined,
          ],
    );
    expect(inspected).toBe(1);
  },
  30_000,
);

it.each([
  {
    operation: { type: 'email.routing.settings' as const, domain: 'acme.com' },
    commands: [
      {
        command: ['email-routing', 'settings', 'get', '--zone', 'acme.com'],
        data: {
          name: 'acme.com',
          enabled: true,
          status: 'ready',
          tag: '11111111111111111111111111111111',
        },
      },
    ],
    expected: {
      name: 'acme.com',
      enabled: true,
      status: 'ready',
      tag: '11111111111111111111111111111111',
    },
  },
  {
    operation: { type: 'email.sending.settings' as const, domain: 'mail.acme.com' },
    commands: [
      {
        command: ['email-routing', 'settings', 'get', '--zone', 'mail.acme.com'],
        status: 1,
        stderr: 'Zone not found: mail.acme.com',
      },
      {
        command: ['email-routing', 'settings', 'get', '--zone', 'acme.com'],
        data: {
          name: 'acme.com',
          enabled: true,
          status: 'ready',
          tag: '11111111111111111111111111111111',
        },
      },
      {
        command: ['email-sending', 'subdomains', 'list', '--zone', 'acme.com'],
        data: [{ name: 'mail.acme.com', enabled: true, id: '22222222222222222222222222222222' }],
      },
    ],
    expected: { name: 'mail.acme.com', enabled: true, id: '22222222222222222222222222222222' },
  },
  {
    operation: { type: 'email.routing.rules.list' as const, domain: 'acme.com' },
    commands: [
      {
        command: [
          'email-routing',
          'rules',
          'list-account',
          '--page',
          '1',
          '--per-page',
          '100',
          '--zone',
          'acme.com',
        ],
        data: Array.from({ length: 100 }, (_, index) => ({
          id: `rule-${index}`,
          name: 'support',
          enabled: index % 2 === 0,
          matchers: [{ type: 'literal', field: 'to', value: `support-${index}@acme.com` }],
          actions: [{ type: 'worker', value: ['my-worker'] }],
        })),
      },
      {
        command: [
          'email-routing',
          'rules',
          'list-account',
          '--page',
          '2',
          '--per-page',
          '100',
          '--zone',
          'acme.com',
        ],
        data: [{ enabled: false, matchers: [{ type: 'all' }], actions: [{ type: 'drop' }] }],
      },
    ],
  },
])('returns structured email data for $operation', async ({ operation, commands, ...example }) => {
  const directory = await temporaryDirectory('void-cf-email-json-');
  const preload = join(directory, 'mock-cf.mjs');
  const callsPath = join(directory, 'calls.json');
  await writeFile(
    preload,
    `import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { writeFileSync } from 'node:fs';
const commands = ${JSON.stringify(commands)};
const calls = [];
child.spawnSync = (_executable, args) => {
  const command = args.slice(1);
  calls.push(command);
  writeFileSync(${JSON.stringify(callsPath)}, JSON.stringify(calls));
  const response = commands[calls.length - 1];
  if (JSON.stringify(command) !== JSON.stringify(response?.command)) {
    return { status: 1, stdout: '', stderr: 'Unexpected email transport command' };
  }
  return { status: response.status ?? 0, stdout: response.data === undefined ? '' : JSON.stringify(response.data), stderr: response.stderr ?? '' };
};
syncBuiltinESMExports();
`,
  );
  const output = await runOperation(
    directory,
    operation,
    { ...systemEnv, CI: 'true', CLOUDFLARE_AUTH_USE_KEYRING: 'false' },
    preload,
  );
  expect(output.status, output.stderr).toBe(0);
  expect(JSON.parse(output.stdout).data).toEqual(
    'expected' in example
      ? example.expected
      : commands.flatMap<unknown>((command) => command.data ?? []),
  );
  expect(JSON.parse(await readFile(callsPath, 'utf8'))).toEqual(
    commands.map((command) => command.command),
  );
});

it.each([
  { label: 'malformed JSON', request: '{', extra: [] },
  { label: 'null request', request: 'null', extra: [] },
  { label: 'array request', request: '[]', extra: [] },
  { label: 'missing operation type', request: '{}', extra: [] },
  { label: 'unknown operation', request: JSON.stringify({ type: 'unknown.operation' }), extra: [] },
  { label: 'legacy command words', request: 'd1', extra: ['list'] },
  {
    label: 'trailing command arguments',
    request: JSON.stringify({ type: 'd1.list' }),
    extra: ['--json'],
  },
])('rejects $label before invoking the provider', async ({ request, extra }) => {
  const directory = await temporaryDirectory('void-operation-protocol-');
  const capture = join(directory, 'provider-ran');
  const preload = join(directory, 'mock-provider.mjs');
  await writeFile(
    preload,
    `import child from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
child.spawnSync = () => {
  writeFileSync(${JSON.stringify(capture)}, 'invoked');
  return {status:0,stdout:'[]',stderr:''};
};
syncBuiltinESMExports();`,
  );
  const output = await runOperation(directory, [request, ...extra], tokenEnv(), preload);
  expect(output.status, output.stderr).toBe(1);
  expect(await pathExists(capture)).toBe(false);
  expect(JSON.parse(output.stdout)).toMatchObject({
    operationResult: 1,
    errors: expect.any(Array),
  });
  expect(output.stdout + output.stderr).not.toContain('synthetic-token');
});

it.each([
  { label: 'signal', code: 10_006, signal: 'SIGTERM', spawnError: false },
  { label: 'spawn error', code: 10_007, signal: null, spawnError: true },
  { label: 'missing exit status', code: 10_006, signal: null, spawnError: false },
])('preserves an inner provider $label without authorizing resource absence', async (example) => {
  const directory = await temporaryDirectory('void-operation-provider-failure-');
  const preload = join(directory, 'failed-provider.mjs');
  await writeFile(
    preload,
    `import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
child.spawnSync = () => ({
  status: null,
  signal: ${JSON.stringify(example.signal)},
  error: ${example.spawnError ? "new Error('Synthetic provider spawn failure.')" : 'undefined'},
  stdout: '[]',
  stderr: '[${example.code}] Resource does not exist.'
});
syncBuiltinESMExports();`,
  );
  const operation =
    example.code === 10_007
      ? { type: 'secret.list' as const, workerName: 'test-worker' }
      : { type: 'r2.bucket.info' as const, name: 'test-bucket' };
  const output = await runOperation(directory, operation, tokenEnv(), preload);
  expect(output.status).toBe(1);
  expect(output.stderr).toContain(`[code: ${example.code}]`);
  const envelope = JSON.parse(output.stdout);
  expect(envelope.operationResult).toBe(1);
  expect(envelope.errorCode).toBeUndefined();
  expect(envelope.failure).toBeUndefined();
  expect(envelope.errors[0].code).toBeUndefined();
  const decoded = decodeCloudflareOperationResult({ ...output, signal: null, error: null });
  expect(decoded.status).toBe(1);
  expect(decoded.data).toBeUndefined();
  expect(decoded.errorCode).toBeUndefined();
  expect(decoded.failure).toBeUndefined();
  if (example.signal) {
    expect(decoded.signal).toBe(example.signal);
  } else {
    expect(decoded.error).toContain(
      example.spawnError
        ? 'Synthetic provider spawn failure.'
        : 'Cloudflare CLI did not report an exit status.',
    );
  }
  expect(output.stdout + output.stderr).not.toContain('synthetic-token');
});

it('rejects a changed tail target before any provider request', async () => {
  const directory = await temporaryDirectory('void-tail-target-');
  const configPath = join(directory, 'wrangler.jsonc');
  await writeFile(
    configPath,
    JSON.stringify({ name: 'changed-worker', account_id: 'test-account' }),
  );
  const output = await runOperation(
    directory,
    { type: 'tail', workerName: 'original-worker', configPath },
    { ...tokenEnv('http://127.0.0.1:1'), CI: undefined },
  );
  expect(output.status).toBe(1);
  expect(output.stderr).toContain('tail target is not pinned');
  expect(output.stdout).toBe('');
});

it('renders binary and text frames from a real Node WebSocket in order and removes the captured tail', async () => {
  const directory = await temporaryDirectory('void-tail-binary-');
  const sockets = new Set<Duplex>();
  const requests: Array<{ method: string | undefined; url: string | undefined; body: string }> = [];
  let initialization: string | undefined;
  const server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) {
      body += chunk;
    }
    requests.push({ method: request.method, url: request.url, body });
    response.setHeader('Content-Type', 'application/json');
    response.end(
      JSON.stringify({
        success: true,
        ...(request.method === 'POST'
          ? {
              result: {
                id: 'owned-tail',
                url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/stream`,
              },
            }
          : {}),
      }),
    );
  });
  server.on('upgrade', (request, socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    const key = request.headers['sec-websocket-key'];
    const accept = createHash('sha1')
      .update(String(key) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: trace-v1\r\n\r\n`,
    );
    let input = Buffer.alloc(0);
    const started = (chunk: Buffer) => {
      input = Buffer.concat([input, chunk]);
      if (input.length < 6) {
        return;
      }
      const length = input[1] & 127;
      if (length >= 126 || input.length < 6 + length) {
        return;
      }
      initialization = Buffer.from(
        input.subarray(6, 6 + length).map((value, index) => value ^ input[2 + (index % 4)]),
      ).toString();
      socket.off('data', started);
      const frame = (value: unknown, opcode: number) => {
        const data = Buffer.from(JSON.stringify(value));
        const header =
          data.length < 126 ? Buffer.from([0x80 | opcode, data.length]) : Buffer.alloc(4);
        if (data.length >= 126) {
          header[0] = 0x80 | opcode;
          header[1] = 126;
          header.writeUInt16BE(data.length, 2);
        }
        return Buffer.concat([header, data]);
      };
      socket.write(
        Buffer.concat([
          frame(
            {
              event: { request: { method: 'POST', url: 'https://isolated.invalid/runtime' } },
              eventTimestamp: 1_790_000_000_000,
              outcome: 'ok',
              logs: [
                { level: 'log', message: ['binary marker \u001b]52;c;ZXZpbA==\u0007'] },
                { level: 'error', message: ['error marker'] },
              ],
            },
            2,
          ),
          frame(
            {
              event: { queue: 'owned-queue' },
              eventTimestamp: 1_790_000_000_001,
              outcome: 'ok',
              logs: [{ level: 'log', message: ['text marker'] }],
            },
            1,
          ),
          Buffer.from([0x88, 0]),
        ]),
      );
      socket.once('data', () => socket.end());
    };
    socket.on('data', started);
  });
  const api = await listen(server);
  // Upgraded sockets keep the server open until they are destroyed.
  cleanups.push(() => {
    for (const socket of sockets) {
      socket.destroy();
    }
  });
  const configPath = join(directory, 'wrangler.json');
  await writeFile(configPath, JSON.stringify({ name: 'test-worker', account_id: 'test-account' }));
  const output = await runOperation(
    directory,
    {
      type: 'tail',
      workerName: 'test-worker',
      configPath,
      search: 'marker',
      versionId: '11111111-2222-3333-4444-555555555555',
    },
    { ...tokenEnv(api), CI: undefined },
  );
  expect(output.status, output.stderr).toBe(0);
  expect(initialization).toBe('{"debug":false}');
  expect(output.stderr).not.toContain('malformed tail');
  expect(output.stdout).toContain('POST https://isolated.invalid/runtime - ok');
  expect(output.stdout).toContain('  (log) binary marker');
  expect(output.stdout).not.toContain('\u001b]');
  expect(output.stdout).not.toContain('\u0007');
  expect(output.stdout).toContain('  (error) error marker');
  expect(output.stdout).toContain('Queue owned-queue - ok');
  expect(output.stdout.indexOf('binary marker')).toBeLessThan(output.stdout.indexOf('text marker'));
  expect(requests).toHaveLength(2);
  expect(JSON.parse(requests[0].body)).toEqual({
    filters: [{ query: 'marker' }, { scriptVersion: '11111111-2222-3333-4444-555555555555' }],
  });
  expect(requests[1]).toEqual({
    method: 'DELETE',
    url: '/client/v4/accounts/test-account/workers/scripts/test-worker/tails/owned-tail',
    body: '',
  });
}, 30_000);

it.each([false, true])(
  'attaches cf to the terminal only for an interactive platform upload (interactive: %s)',
  async (interactive) => {
    const directory = await temporaryDirectory('void-cf-interactive-upload-');
    const requests: Array<string> = [];
    const api = await listen(
      createServer((request, response) => {
        requests.push(`${request.method} ${request.url}`);
        response.statusCode = 500;
        response.end();
      }),
    );
    const configPath = join(directory, 'wrangler.json');
    await writeFile(
      join(directory, 'index.js'),
      'export default { fetch() { return new Response("ok") } };',
    );
    await writeFile(
      configPath,
      JSON.stringify({
        name: 'test-worker',
        account_id: 'test-account',
        compatibility_date: '2026-09-29',
        main: 'index.js',
        no_bundle: true,
      }),
    );
    const record = join(directory, 'cf-stdio.json');
    const preload = join(directory, 'mock-interactive-upload.mjs');
    await writeFile(
      preload,
      `import child from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const actualSpawnSync=child.spawnSync;
child.spawnSync = (binary, args, options) => {
  if(args.slice(1,4).join(' ') !== 'workers versions create') return actualSpawnSync(binary,args,options);
  writeFileSync(${JSON.stringify(record)}, JSON.stringify({stdio:options.stdio,args:args.slice(1)}));
  return options.stdio === 'inherit'
    ? { status:0, stdout:null, stderr:null }
    : { status:0, stdout:JSON.stringify({id:'11111111-1111-4111-8111-111111111111'}), stderr:'' };
};
syncBuiltinESMExports();`,
    );
    const output = await runOperation(
      directory,
      {
        type: 'versions.upload',
        configPath,
        message: '-review',
        ...(interactive ? { interactive } : {}),
      },
      unproxiedEnv(api),
      preload,
    );
    expect(output.status, output.stderr).toBe(0);
    const called = JSON.parse(await readFile(record, 'utf8'));
    expect(called.args).toEqual([
      'workers',
      'versions',
      'create',
      '--prebuilt',
      '--message=-review',
    ]);
    if (interactive) {
      expect(called.stdio).toBe('inherit');
      // The terminal shows cf's own output; no result envelope follows it.
      expect(output.stdout).toBe('');
    } else {
      expect(called.stdio).toEqual(['ignore', 'pipe', 'pipe']);
      expect(JSON.parse(output.stdout).data).toEqual({
        versionId: '11111111-1111-4111-8111-111111111111',
      });
    }
    expect(requests).toEqual([]);
  },
  30_000,
);

const paidWorkers = { id: 'workers.enabled', allocation: { type: 'bool', value: true } };
const workflowGrant = (key: string, value: number) => ({
  id: 'workflows.' + key,
  allocation: { type: 'max_count', value },
});
const stepsGrant = workflowGrant('max_step_count', 2000);
const freeRetention = 3 * 86_400_000;
const paidRetention = 30 * 86_400_000;

type WorkflowsRequest = Extract<CloudflareOperation, { type: 'workflows.entitlement' }>;
const workflowPlans: Array<
  [string, Array<unknown>, Partial<WorkflowsRequest>, boolean | undefined]
> = [
  ['Paid', [paidWorkers], { schedules: true, retentionMs: paidRetention }, true],
  [
    'paid allocation',
    [workflowGrant('max_concurrent_instances', 10_000)],
    { schedules: true },
    true,
  ],
  [
    'Free allocation overrides Paid',
    [paidWorkers, workflowGrant('max_concurrent_instances', 100)],
    { schedules: true },
    false,
  ],
  ['custom step limit', [stepsGrant], { steps: 2000 }, true],
  ['over custom step limit', [stepsGrant], { steps: 2001 }, false],
  ['Free limits', [], { steps: 1024, concurrency: 100, retentionMs: freeRetention }, true],
  ['over Free concurrency', [], { concurrency: 101 }, false],
  ['over Free retention', [], { retentionMs: freeRetention + 1 }, false],
  ['over Paid retention', [paidWorkers], { retentionMs: paidRetention + 1 }, false],
  ['expired plan', [{ ...paidWorkers, deleted_date: '2025-01-01' }], { schedules: true }, false],
  ['FedRAMP', [], { fedramp: true, schedules: true }, true],
  ['restricted FedRAMP', [stepsGrant], { fedramp: true, schedules: true }, false],
  ['missing permission', [], {}, undefined],
];
it.each(workflowPlans)(
  'checks Workflow account limits for %s',
  async (_name, grants, request, eligible) => {
    const api = await listen(
      createServer((req, res) => {
        expect(req.method).toBe('GET');
        expect(req.url).toBe('/client/v4/accounts/test-account/entitlements');
        res.writeHead(eligible === undefined ? 403 : 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: eligible !== undefined, result: grants }));
      }),
    );
    const output = await runOperation(
      await temporaryDirectory('void-workflow-plan-'),
      {
        type: 'workflows.entitlement',
        fedramp: false,
        schedules: false,
        steps: 0,
        concurrency: 0,
        retentionMs: 0,
        ...request,
      },
      tokenEnv(api),
    );
    expect(output.status).toBe(eligible === undefined ? 1 : 0);
    expect(decodeCloudflareOperationResult(output).data).toBe(eligible);
  },
);

it.each(['canonical', 'alias', 'bearer'] as const)(
  'reads the account workers.dev subdomain with %s credentials',
  async (credentials) => {
    const directory = await temporaryDirectory('void-cf-subdomain-');
    const requests: Array<{
      path: string | undefined;
      key: string | undefined;
      email: string | undefined;
      authorization: string | undefined;
    }> = [];
    const api = await listen(
      createServer((request, response) => {
        requests.push({
          path: request.url,
          key: request.headers['x-auth-key'] as string | undefined,
          email: request.headers['x-auth-email'] as string | undefined,
          authorization: request.headers.authorization,
        });
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ success: true, result: { subdomain: 'my-team' } }));
      }),
    );
    const env = {
      ...systemEnv,
      CI: 'true',
      CLOUDFLARE_ACCOUNT_ID: 'test-account',
      CLOUDFLARE_API_BASE_URL: api + '/client/v4',
      ...(credentials === 'bearer'
        ? { CLOUDFLARE_API_TOKEN: 'synthetic-token' }
        : credentials === 'canonical'
          ? { CLOUDFLARE_API_KEY: 'synthetic-key', CLOUDFLARE_EMAIL: 'dev@example.test' }
          : { CF_API_KEY: 'synthetic-key', CF_EMAIL: 'dev@example.test' }),
    };
    const output = await runOperation(directory, { type: 'workers.subdomain.get' }, env);
    expect(output.status, output.stderr).toBe(0);
    expect(decodeCloudflareOperationResult(output).data).toEqual({ subdomain: 'my-team' });
    expect(requests).toEqual([
      {
        path: '/client/v4/accounts/test-account/workers/subdomain',
        key: credentials === 'bearer' ? undefined : 'synthetic-key',
        email: credentials === 'bearer' ? undefined : 'dev@example.test',
        authorization: credentials === 'bearer' ? 'Bearer synthetic-token' : undefined,
      },
    ]);
    expect(output.stdout + output.stderr).not.toContain('synthetic-');
  },
);

it.each([
  { name: 'HTTP failure', status: 403, body: { success: false, errors: [] } },
  { name: 'API failure', status: 200, body: { success: false, result: { subdomain: 'team' } } },
  { name: 'missing subdomain', status: 200, body: { success: true, result: {} } },
  { name: 'empty subdomain', status: 200, body: { success: true, result: { subdomain: ' ' } } },
  { name: 'invalid type', status: 200, body: { success: true, result: { subdomain: 42 } } },
  { name: 'redirect', status: 302, body: {} },
])('rejects a subdomain lookup with $name', async ({ status, body }) => {
  const directory = await temporaryDirectory('void-cf-subdomain-error-');
  let redirected = false;
  const api = await listen(
    createServer((request, response) => {
      if (request.url === '/redirected') {
        redirected = true;
      }
      response.writeHead(status, { 'Content-Type': 'application/json', Location: '/redirected' });
      response.end(JSON.stringify(body));
    }),
  );
  const output = await runOperation(directory, { type: 'workers.subdomain.get' }, tokenEnv(api));
  expect(output.status).toBe(1);
  expect(decodeCloudflareOperationResult(output).data).toBeUndefined();
  expect(redirected).toBe(false);
  expect(output.stdout + output.stderr).not.toContain('synthetic-token');
});

it('deletes a Preview through the pinned cf and reads its error code', async () => {
  const directory = await temporaryDirectory('void-cf-preview-delete-');
  const preload = join(directory, 'mock-cf.mjs');
  const callsPath = join(directory, 'calls.json');
  const configPath = join(directory, 'wrangler.json');
  await writeFile(configPath, JSON.stringify({ name: 'test-worker', account_id: 'test-account' }));
  await writeFile(
    preload,
    `import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { writeFileSync } from 'node:fs';
child.spawnSync = (_executable, args) => {
  writeFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args.slice(1)));
  return { status: 1, stdout: '', stderr: 'Preview not found [code: 10025]' };
};
syncBuiltinESMExports();
`,
  );
  const output = await runOperation(
    directory,
    { type: 'previews.delete', configPath, workerName: 'test-worker', previewName: 'pr-64' },
    { ...systemEnv, CI: 'true', CLOUDFLARE_AUTH_USE_KEYRING: 'false' },
    preload,
  );
  expect(output.status).toBe(1);
  expect(JSON.parse(output.stdout)).toMatchObject({ errorCode: 10_025 });
  expect(JSON.parse(await readFile(callsPath, 'utf8'))).toEqual([
    'previews',
    'delete',
    'pr-64',
    '--worker=test-worker',
    '--force',
  ]);
});
