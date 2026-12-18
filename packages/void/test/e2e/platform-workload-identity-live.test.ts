import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import spawn from 'cross-spawn';
import { createRemoteJWKSet, decodeJwt, jwtVerify } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';

// Gated live e2e for project workload identity (platform design record 0107). Runs only when
// VOID_E2E_PLATFORM_URL and VOID_E2E_NAMESPACE are set, and skips each test otherwise; no CI job
// sets the platform URL. The platform must have workload identity turned on
// (`void platform upgrade --workload-identity`). See README.md in this directory.

// Read env inside hooks and tests, never at module load: Vitest collects this file before the
// runner injects the job env.
function platformUrl(): string {
  return (process.env.VOID_E2E_PLATFORM_URL ?? '').replace(/\/+$/, '');
}
function namespace(): string {
  return process.env.VOID_E2E_NAMESPACE ?? '';
}
// Live platform deploys are unverified on Windows.
function e2eEnabled(): boolean {
  return platformUrl().length > 0 && namespace().length > 0 && process.platform !== 'win32';
}
const SKIP_NOTE = 'VOID_E2E_PLATFORM_URL + VOID_E2E_NAMESPACE not set (or win32) — skipped';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const CLI_ENTRY = join(ROOT, 'packages', 'void', 'dist', 'cli', 'cli.mjs');
// A deploy of this app takes about a minute; a first deploy also provisions its database.
const DEPLOY_TIMEOUT_MS = 480_000;
// A guess: a minute for a new hostname's route to propagate, with room for slow requests.
const URL_READY_MS = 120_000;
const SETUP_TIMEOUT_MS = 2 * (DEPLOY_TIMEOUT_MS + URL_READY_MS);

type Project = { slug: string; app: IsolatedPlayground; url: string; id: string };
type Minted = { token: string; expiresAt: number };

let caller: Project | undefined;
let receiver: Project | undefined;
// Why the fixtures could not be set up, so each test reports it instead of a bare undefined.
let setupError: string | undefined;

function slug(name: 'caller' | 'receiver'): string {
  return `void-e2e-${namespace()}-wid-${name}`;
}

/** The CLI's env: the selected platform with the operator's saved login or `VOID_TOKEN`. */
function cliEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, VOID_API_URL: platformUrl() };
  delete env.VOID_DEPLOY_DEBUG;
  delete env.VOID_PROJECT;
  for (const name of Object.keys(env)) {
    if (name.startsWith('VOID_E2E_')) {
      delete env[name];
    }
  }
  return env;
}

/**
 * Credentials for requests to the platform's Cloudflare Access, when it protects the apps. Set
 * VOID_E2E_ACCESS_CLIENT_ID and VOID_E2E_ACCESS_CLIENT_SECRET to an Access service token that the
 * platform's apps admit. Without them, requests carry no Access credentials.
 */
function accessHeaders(): Record<string, string> {
  const id = process.env.VOID_E2E_ACCESS_CLIENT_ID;
  const secret = process.env.VOID_E2E_ACCESS_CLIENT_SECRET;
  return id && secret ? { 'CF-Access-Client-Id': id, 'CF-Access-Client-Secret': secret } : {};
}

/** Run `void deploy` in `cwd` without a terminal, as CI does, and collect what it prints. */
function deploy(cwd: string, project: string) {
  const child = spawn('node', [CLI_ENTRY, 'deploy', '--project', project], {
    cwd,
    env: cliEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const collect = (chunk: Buffer) => {
    output += chunk.toString();
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  const timer = setTimeout(() => child.kill('SIGTERM'), DEPLOY_TIMEOUT_MS);
  return new Promise<{ status: number | null; output: string }>((resolve) => {
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, output: stripVTControlCharacters(output) });
    });
  });
}

/** The deployed app's URL, from the title of the summary box. */
function deployedUrl(output: string): string | undefined {
  return output.match(/╭─ (https:\/\/\S+)/)?.[1];
}

/** A request to the deployed app. Never follows redirects, so an Access login page is visible. */
function call(
  project: Project,
  path: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(new URL(path, project.url), {
    redirect: 'manual',
    headers: { ...accessHeaders(), ...headers },
    signal: AbortSignal.timeout(30_000),
  });
}

/** Wait for the new hostname's route to serve the fixture's route, with a clear error if Access blocks it. */
async function waitUntilServing(project: Project): Promise<void> {
  const deadline = Date.now() + URL_READY_MS;
  let last = 'no response';
  while (Date.now() < deadline) {
    try {
      const res = await call(project, '/api/health');
      if (res.status === 200) {
        return;
      }
      const location = res.headers.get('location') ?? '';
      last = location.includes('cloudflareaccess.com')
        ? 'redirected to Cloudflare Access; set VOID_E2E_ACCESS_CLIENT_ID and VOID_E2E_ACCESS_CLIENT_SECRET to a service token the platform admits'
        : `HTTP ${res.status}`;
    } catch (error) {
      last = String(error);
    }
    await delay(3000);
  }
  throw new Error(`${project.url} did not serve /api/health: ${last}`);
}

/** Routes added to the isolated copy; the tracked playground is not modified. */
const MINT_ROUTE = `import { defineHandler } from 'void';
import { getWorkloadToken } from 'void/workload-identity';

export const GET = defineHandler(async (c) => {
  const audience = c.req.query('audience');
  if (!audience) {
    return c.json({ error: 'audience is required' }, 400);
  }
  return c.json(await getWorkloadToken({ audience }));
});
`;

const VERIFY_ROUTE = `import { defineHandler } from 'void';
import { verifyWorkloadToken } from 'void/workload-identity';

export const GET = defineHandler(async (c) => {
  return c.json({ caller: await verifyWorkloadToken(c.req.raw) });
});
`;

async function deployProject(name: 'caller' | 'receiver'): Promise<Project> {
  const app = await createIsolatedPlayground(ROOT, 'playground/react-pages');
  const dir = join(app.root, 'routes', 'api', 'wid');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'mint.ts'), MINT_ROUTE);
  writeFileSync(join(dir, 'verify.ts'), VERIFY_ROUTE);
  console.log(`live workload identity fixture (${name}): ${app.root}`);
  const result = await deploy(app.root, slug(name));
  if (result.status !== 0) {
    await app.cleanup();
    throw new Error(`deploy of ${slug(name)} failed:\n${result.output}`);
  }
  const url = deployedUrl(result.output);
  if (!url) {
    await app.cleanup();
    throw new Error(`no URL in the deploy output of ${slug(name)}:\n${result.output}`);
  }
  return { slug: slug(name), app, url, id: '' };
}

/** Wait for the app, then learn its project ID. */
async function learnProjectId(project: Project): Promise<void> {
  await waitUntilServing(project);
  // The project's ID is not printed by the deploy; the platform puts it in every token's subject.
  const res = await call(project, '/api/wid/mint?audience=e2e-probe');
  if (res.status !== 200) {
    throw new Error(
      `${project.slug} could not mint a workload token (HTTP ${res.status}): ${await res.text()}`,
    );
  }
  const sub = decodeJwt((await res.json<Minted>()).token).sub ?? '';
  project.id = sub.replace(/^project:/, '');
}

/** The platform's OIDC issuer: `<API URL>/oidc`. */
function issuer(): string {
  return `${platformUrl()}/oidc`;
}

async function mint(project: Project, audience: string): Promise<Minted> {
  const res = await call(project, `/api/wid/mint?audience=${encodeURIComponent(audience)}`);
  expect(res.status, await res.clone().text()).toBe(200);
  return await res.json<Minted>();
}

async function verifiedCaller(project: Project, token?: string): Promise<string | null> {
  const res = await call(
    project,
    '/api/wid/verify',
    token ? { Authorization: `Bearer ${token}` } : {},
  );
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json<{ caller: { projectId: string } | null }>()).caller?.projectId ?? null;
}

describe('project workload identity on a Void platform (live)', () => {
  beforeAll(async () => {
    if (!e2eEnabled()) {
      return;
    }
    try {
      // Deploy both before waiting, so a platform that protects new apps shows both to make public.
      caller = await deployProject('caller');
      receiver = await deployProject('receiver');
      await learnProjectId(caller);
      await learnProjectId(receiver);
    } catch (error) {
      setupError = error instanceof Error ? error.message : String(error);
    }
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    // Only the local copies go. The platform projects and their deployments stay.
    await caller?.app.cleanup();
    await receiver?.app.cleanup();
  });

  function ready(ctx: {
    skip: (note: string) => void;
  }): { caller: Project; receiver: Project } | undefined {
    if (!e2eEnabled()) {
      ctx.skip(SKIP_NOTE);
      return undefined;
    }
    expect(setupError, 'fixtures could not be set up').toBeUndefined();
    expect(caller && receiver, 'fixtures missing').toBeTruthy();
    return { caller: caller!, receiver: receiver! };
  }

  it('publishes an issuer discovery document and signing keys', async (ctx) => {
    if (!ready(ctx)) {
      return;
    }
    const discovery = await fetch(`${issuer()}/.well-known/openid-configuration`, {
      headers: accessHeaders(),
      redirect: 'manual',
    });
    expect(
      discovery.status,
      'workload identity is not on; run `void platform upgrade --workload-identity`',
    ).toBe(200);
    const metadata = await discovery.json<{ issuer?: string; jwks_uri?: string }>();
    expect(metadata.issuer).toBe(issuer());
    expect(metadata.jwks_uri).toBe(`${issuer()}/.well-known/jwks.json`);
    const jwks = await fetch(metadata.jwks_uri!, { headers: accessHeaders(), redirect: 'manual' });
    expect(jwks.status).toBe(200);
    const keys = (await jwks.json<{ keys?: Array<{ kid?: string; d?: string }> }>()).keys ?? [];
    expect(keys.length).toBeGreaterThan(0);
    // Public keys only.
    expect(keys.every((key) => key.kid && key.d === undefined)).toBe(true);
  });

  it('mints a token that names the project, the audience and a short lifetime', async (ctx) => {
    const projects = ready(ctx);
    if (!projects) {
      return;
    }
    const audience = 'e2e-audience';
    const { token, expiresAt } = await mint(projects.caller, audience);
    const keys = createRemoteJWKSet(new URL(`${issuer()}/.well-known/jwks.json`), {
      headers: accessHeaders(),
    });
    const { payload } = await jwtVerify(token, keys, { issuer: issuer(), audience });
    expect(payload.sub).toBe(`project:${projects.caller.id}`);
    expect(payload.exp).toBe(expiresAt);
    // The default lifetime is 300 seconds; the limit is 900.
    const lifetime = (payload.exp ?? 0) - (payload.iat ?? 0);
    expect(lifetime).toBeGreaterThan(0);
    expect(lifetime).toBeLessThanOrEqual(900);
    expect(typeof payload.jti).toBe('string');
  });

  it('mints a new token on every call', async (ctx) => {
    const projects = ready(ctx);
    if (!projects) {
      return;
    }
    const first = await mint(projects.caller, 'e2e-audience');
    const second = await mint(projects.caller, 'e2e-audience');
    expect(decodeJwt(first.token).jti).not.toBe(decodeJwt(second.token).jti);
  });

  it('lets one project verify a token addressed to it from another project', async (ctx) => {
    const projects = ready(ctx);
    if (!projects) {
      return;
    }
    const { token } = await mint(projects.caller, `project:${projects.receiver.id}`);
    expect(await verifiedCaller(projects.receiver, token)).toBe(projects.caller.id);
  });

  it('rejects a token addressed to another project or audience, or no token', async (ctx) => {
    const projects = ready(ctx);
    if (!projects) {
      return;
    }
    const toCaller = await mint(projects.caller, `project:${projects.caller.id}`);
    // The receiver must not accept a token the caller minted for itself.
    expect(await verifiedCaller(projects.receiver, toCaller.token)).toBeNull();
    const toOther = await mint(projects.caller, 'some-cloud-provider');
    expect(await verifiedCaller(projects.receiver, toOther.token)).toBeNull();
    expect(await verifiedCaller(projects.receiver)).toBeNull();
    expect(await verifiedCaller(projects.receiver, 'not.a.jwt')).toBeNull();
  });
});
