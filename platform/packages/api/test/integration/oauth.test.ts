import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeployArtifact } from '@void/deploy-core';
import { eq, isNull, sql } from 'drizzle-orm';
import {
  beforeAll,
  beforeEach,
  afterAll,
  afterEach,
  describe,
  it,
  onTestFinished,
  expect,
  vi,
} from 'vite-plus/test';
import { prepareDeployArtifact } from 'void/deploy';
import { aiLoggingKey, PLAN_AI_LOGGING_SETTING } from '../../src/ai-logging-policy.ts';
import { computeAssetHash } from '../../src/assets.ts';
import { importLegacyAuthentication } from '../../src/auth/configuration.ts';
import {
  registerOAuthClient,
  disableOAuthClient,
  verifyOAuthDeployment,
  activeOAuthApproval,
  setOAuthPreviewPermission,
  purgeExpiredOAuthRequests,
} from '../../src/auth/oauth.ts';
import { createCodeChallenge } from '../../src/auth/pkce.ts';
import { revokeConnectionSessions } from '../../src/auth/sessions.ts';
import { getProjectResources } from '../../src/db.ts';
import { processDeploymentBatch } from '../../src/deployment-execution.ts';
import type { ApiEnv } from '../../src/env.ts';
import app from '../../src/index.ts';
import { setPlatformSetting } from '../../src/platform-settings.ts';
import { reapExpiredPreviews } from '../../src/provisioning/cleanup.ts';
import { DomainRequestLimit } from '../../src/provisioning/domain-request-limit.ts';
import {
  emailDestinations,
  oauthClients,
  oauthGrants,
  oauthRefreshTokens,
  oauthRequests,
  operatorEvents,
  users,
  projects,
} from '../../src/schema.ts';
import { failAiLoggingWrites } from './ai-logging-helpers.ts';
import {
  setupEnv,
  teardownEnv,
  clearTables,
  createTestUser,
  createTestProject,
  createMockExecutionContext,
  mockCfApi,
  cfSuccess,
  presignedKey,
  putPresigned,
  readAllEvents,
  skipOrphanSweepDelay,
  startTestSession,
} from './helpers.ts';
import type { TestEnv } from './helpers.ts';

let env: TestEnv & { DEPLOYMENTS_QUEUE?: Queue };
let user: Awaited<ReturnType<typeof createTestUser>>;
let registration: Awaited<ReturnType<typeof registerOAuthClient>>;
const origin = 'https://platform.example.com';
const redirect = 'https://build.example.com/auth/callback';
const verifier = 'v'.repeat(64);
const state = 's'.repeat(32);
const artifact = createDeployArtifact({
  manifest: { version: 3, assetManifestVersion: 2, bindings: {} },
  assetManifest: {},
  workerFiles: { 'index.js': btoa("export default { fetch() { return new Response('ok') } }") },
});
const ctx = createMockExecutionContext();

type PresignedUpload = Readonly<{ url: string; headers: Record<string, string> }>;
type PackedAsset = Readonly<{ path: string; bytes: Uint8Array; hash: string }>;

function packAsset(path: string, text: string): PackedAsset {
  const bytes = new TextEncoder().encode(text);
  return { path, bytes, hash: computeAssetHash(bytes.slice().buffer, path) };
}

function manifestOf(assets: ReadonlyArray<PackedAsset>) {
  return Object.fromEntries(
    assets.map((asset) => [
      asset.path,
      {
        blake3: asset.hash,
        hash: asset.hash,
        md5: createHash('md5').update(asset.bytes).digest('hex'),
        size: asset.bytes.length,
      },
    ]),
  );
}

/** One segment holding these assets, as a current CLI packs it. */
function packSegment(assets: ReadonlyArray<PackedAsset>) {
  const bytes = new Uint8Array(assets.reduce((total, asset) => total + asset.bytes.length, 0));
  let offset = 0;
  for (const asset of assets) {
    bytes.set(asset.bytes, offset);
    offset += asset.bytes.length;
  }
  return {
    bytes,
    segment: {
      sha256: createHash('sha256').update(bytes).digest('hex'),
      md5: createHash('md5').update(bytes).digest('hex'),
      size: bytes.length,
      assets: assets.map((asset) => ({ hash: asset.hash, size: asset.bytes.length })),
    },
  };
}

function ownerHeaders() {
  return { Authorization: 'Bearer ' + user.jwt, 'Content-Type': 'application/json' };
}
const basic = () => 'Basic ' + btoa(registration.client.id + ':' + registration.clientSecret);
function cookies(response: Response) {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
}
async function request(path: string, init?: RequestInit) {
  return app.fetch(new Request(origin + path, init), env, ctx);
}
async function authorize(extra: Record<string, string> = {}) {
  const params = new URLSearchParams({
    client_id: registration.client.id,
    redirect_uri: redirect,
    response_type: 'code',
    scope: 'profile',
    state,
    code_challenge: await createCodeChallenge(verifier),
    code_challenge_method: 'S256',
    ...extra,
  });
  const response = await request('/oauth/authorize?' + params, {
    headers: { Cookie: '__Host-void_oauth_user=' + user.jwt },
  });
  const html = await response.text();
  return {
    response,
    html,
    cookie: cookies(response) + '; __Host-void_oauth_user=' + user.jwt,
    id: html.match(/name="request" value="([^"]+)"/)?.[1],
  };
}
async function approve(id: string, cookie: string, decision = 'approve') {
  return request('/oauth/approve', {
    method: 'POST',
    headers: {
      Origin: origin,
      Cookie: cookie,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ request: id, decision }),
  });
}
async function exchange(
  code: string,
  overrides: Record<string, string> = {},
  authorization = basic(),
) {
  return request('/oauth/token', {
    method: 'POST',
    headers: { Authorization: authorization, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: redirect,
      ...overrides,
    }),
  });
}
async function refresh(
  refreshToken: string,
  overrides: Record<string, string> = {},
  authorization = basic(),
) {
  return request('/oauth/token', {
    method: 'POST',
    headers: { Authorization: authorization, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      ...overrides,
    }),
  });
}
async function connect(extra: Record<string, string> = {}) {
  const flow = await authorize(extra);
  expect(flow.response.status).toBe(200);
  const consent = await approve(flow.id!, flow.cookie);
  expect(consent.status).toBe(302);
  const location = new URL(consent.headers.get('Location')!);
  expect(location.searchParams.get('state')).toBe(state);
  expect(location.searchParams.has('token')).toBe(false);
  const code = location.searchParams.get('code')!;
  const token = await exchange(code);
  expect(token.status).toBe(200);
  return {
    code,
    token: await token.json<{
      access_token: string;
      refresh_token: string;
      scope: string;
      expires_in: number;
    }>(),
  };
}
async function publishApproval(profile: string, slug: string, prepared = artifact) {
  const pending = await request('/oauth/deployment-requests', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + profile, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      redirect_uri: redirect,
      state,
      code_challenge: await createCodeChallenge(verifier),
      code_challenge_method: 'S256',
      slug,
      checkpoint: 'checkpoint-123',
      artifact: prepared,
    }),
  });
  expect(pending.status).toBe(201);
  const { request_id: id } = await pending.json<{ request_id: string }>();
  const opened = await request('/oauth/authorize?request=' + id, {
    headers: { Cookie: '__Host-void_oauth_user=' + user.jwt },
  });
  expect(opened.status).toBe(200);
  return {
    id,
    cookie: cookies(opened) + '; __Host-void_oauth_user=' + user.jwt,
    html: await opened.text(),
  };
}

/** Approve publishing `prepared` and return the app's deploy credentials. */
async function approvedHeaders(profile: string, slug: string, prepared: typeof artifact) {
  const flow = await publishApproval(profile, slug, prepared);
  const consent = await approve(flow.id, flow.cookie);
  const { access_token: access } = await (
    await exchange(new URL(consent.headers.get('Location')!).searchParams.get('code')!)
  ).json<{ access_token: string }>();
  return {
    flowId: flow.id,
    html: flow.html,
    headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' },
  };
}

async function signSegment(
  projectId: string,
  headers: Record<string, string>,
  segment: ReturnType<typeof packSegment>['segment'],
): Promise<PresignedUpload> {
  const response = await request('/projects/' + projectId + '/deploy/asset-segment-urls', {
    method: 'POST',
    headers,
    body: JSON.stringify({ segments: [segment] }),
  });
  expect(response.status).toBe(200);
  const [upload] = (await response.json<{ uploads: Array<PresignedUpload> }>()).uploads;
  return upload;
}
beforeAll(async () => {
  env = await setupEnv();
});
afterAll(teardownEnv);
beforeEach(async () => {
  await clearTables(env.db);
  env.AUTH_REDIRECT_URI = origin + '/auth/callback';
  delete env.DEV_AUTH_BYPASS;
  env.DEPLOYMENTS_QUEUE = {
    send: async (body: unknown) =>
      processDeploymentBatch(
        {
          queue: 'deployments',
          messages: [
            { body, ack() {}, retry() {}, attempts: 1, id: 'message', timestamp: new Date() },
          ],
          ackAll() {},
          retryAll() {},
        } as unknown as MessageBatch<unknown>,
        env as unknown as ApiEnv['Bindings'],
      ),
  } as unknown as Queue;
  user = await createTestUser(env.db, 'alice', 'github', '12345');
  registration = await registerOAuthClient(env.db, {
    name: 'Vibevoid',
    operator: 'App operator',
    redirectUris: [redirect],
    scopes: ['profile', 'deploy:approve'],
  });
});
afterEach(() => vi.restoreAllMocks());

describe('registered OAuth applications', () => {
  it('Flagship gives private previews separate apps and reaps the expired preview with readiness off', async () => {
    await setOAuthPreviewPermission(env.db, registration.client.id, true);
    const { token } = await connect({ scope: 'profile preview:deploy' });
    const headers = {
      Authorization: 'Bearer ' + token.access_token,
      'Content-Type': 'application/json',
    };
    const prepared = createDeployArtifact({
      ...artifact,
      manifest: { ...artifact.manifest, version: 8, bindings: { flagship: true } },
    });
    const cloudflare = mockCfApi();
    const base = cloudflare.getMockImplementation() as typeof fetch;
    const apps: Array<{ id: string; name: string }> = [];
    const deleted: Array<string> = [];
    cloudflare.mockImplementation(async (url, init) => {
      if (!String(url).includes('/flagship/apps')) {
        return base(url, init);
      }
      if (init?.method === 'POST') {
        const made = { id: 'app-' + apps.length, name: JSON.parse(String(init.body)).name };
        apps.push(made);
        return cfSuccess(made);
      }
      if (init?.method === 'DELETE') {
        deleted.push(String(url).split('/').at(-1)!);
        return cfSuccess(null);
      }
      return cfSuccess(apps);
    });
    const ids: Array<string> = [];
    onTestFinished(() => {
      delete env.PLATFORM_CAPABILITIES;
    });
    env.PLATFORM_CAPABILITIES = JSON.stringify({
      ai: true,
      customDomains: true,
      email: true,
      githubActions: true,
      githubOAuth: true,
      googleOAuth: true,
      managedBuilds: true,
      sandbox: true,
      flagship: true,
    });
    for (const workspace of ['flagship-preview-a', 'flagship-preview-b']) {
      const created = await request('/oauth/previews', {
        method: 'POST',
        headers,
        body: JSON.stringify({ workspace }),
      });
      const { project_id: projectId } = await created.json<{ project_id: string }>();
      const issue = (input: typeof prepared) =>
        request('/oauth/preview-deployment-requests', {
          method: 'POST',
          headers,
          body: JSON.stringify({ project_id: projectId, checkpoint: 'head', artifact: input }),
        });
      const invalid = await issue(
        createDeployArtifact({
          ...prepared,
          manifest: { ...prepared.manifest, vars: { FLAGS: 'collision' } },
        }),
      );
      expect(invalid.status).toBe(400);

      const approved = await issue(prepared);
      expect(approved.status).toBe(201);
      const { access_token: access, approval_id: approvalId } = await approved.json<{
        access_token: string;
        approval_id: string;
      }>();
      const deploy = await request('/projects/' + projectId + '/deploy', {
        method: 'POST',
        headers: {
          ...headers,
          Authorization: 'Bearer ' + access,
          'x-void-deploy-idempotency-key': approvalId,
        },
        body: JSON.stringify(prepared),
      });
      expect(await readAllEvents(deploy)).toContainEqual(
        expect.objectContaining({ event: 'done' }),
      );
      const resources = await getProjectResources(env.db, projectId);
      expect(resources).toEqual([
        expect.objectContaining({
          type: 'flagship',
          binding_name: 'FLAGS',
          cf_id: apps.at(-1)?.id,
        }),
      ]);
      const denied = await request('/projects/' + projectId + '/flags/probe', {
        method: 'PUT',
        headers: { ...headers, Authorization: 'Bearer ' + access },
        body: JSON.stringify({ value: true }),
      });
      expect(denied.status).toBe(403);
      ids.push(projectId);
    }
    expect(apps.map(({ name }) => name)).toEqual(
      ids.map((id) => id.replaceAll('_', '-') + '-flags'),
    );
    await env.db
      .update(projects)
      .set({ preview_expires_at: '2000-01-01T00:00:00Z' })
      .where(eq(projects.id, ids[0]));
    delete env.PLATFORM_CAPABILITIES;
    await reapExpiredPreviews(
      env.db,
      env as unknown as ApiEnv['Bindings'],
      new DomainRequestLimit('hourly'),
    );
    expect(deleted).toEqual([apps[0].id]);
    expect(await getProjectResources(env.db, ids[0])).toEqual([]);
    expect(await getProjectResources(env.db, ids[1])).toEqual([
      expect.objectContaining({ cf_id: apps[1].id }),
    ]);
  });

  it('signs only the assets declared by a private preview receipt', async () => {
    await setOAuthPreviewPermission(env.db, registration.client.id, true);
    const { token } = await connect({ scope: 'profile preview:deploy' });
    const headers = {
      Authorization: 'Bearer ' + token.access_token,
      'Content-Type': 'application/json',
    };
    const project = await (
      await request('/oauth/previews', {
        method: 'POST',
        headers,
        body: JSON.stringify({ workspace: 'asset-preview' }),
      })
    ).json<{ project_id: string }>();
    const asset = {
      blake3: computeAssetHash(new TextEncoder().encode('app').buffer, '/app.js'),
      md5: 'a'.repeat(32),
      size: 3,
      contentType: 'text/javascript',
    };
    const otherAsset = {
      ...asset,
      blake3: computeAssetHash(new TextEncoder().encode('page').buffer, '/page.js'),
      md5: 'b'.repeat(32),
      size: 4,
    };
    const prepared = createDeployArtifact({
      ...artifact,
      assetManifest: {
        '/app.js': { ...asset, hash: asset.blake3 },
        '/page.js': { ...otherAsset, hash: otherAsset.blake3 },
        '/wrong-type.js': {
          ...asset,
          blake3: 'd'.repeat(32),
          hash: 'd'.repeat(32),
          size: '3' as unknown as number,
        },
      },
    });
    const issued = await request('/oauth/preview-deployment-requests', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        project_id: project.project_id,
        checkpoint: 'head',
        artifact: prepared,
      }),
    });
    const receipt = await issued.json<{ access_token: string; approval_id: string }>();
    const upload = (...assets: Array<typeof asset>) =>
      request('/projects/' + project.project_id + '/deploy/upload-urls', {
        method: 'POST',
        headers: { ...headers, Authorization: 'Bearer ' + receipt.access_token },
        body: JSON.stringify({ assets }),
      });
    expect((await upload(asset)).status).toBe(200);
    expect((await upload(otherAsset, asset, asset)).status).toBe(200);
    expect((await upload({ ...asset, size: 4 })).status).toBe(403);
    expect((await upload({ ...asset, md5: 'b'.repeat(32) })).status).toBe(403);
    expect((await upload({ ...asset, blake3: 'c'.repeat(32) })).status).toBe(403);
    expect((await upload(otherAsset, { ...asset, size: 4 })).status).toBe(403);
    expect((await upload({ ...asset, blake3: 'd'.repeat(32) })).status).toBe(403);
    const [record] = await env.db
      .select()
      .from(oauthRequests)
      .where(eq(oauthRequests.id, receipt.approval_id));
    expect(record.data.artifact?.workerFiles).toBeUndefined();
    expect(record.data.workerModules).toEqual(['index.js']);
  });
  it('requires user consent to private previews without elevating old grants', async () => {
    const { token: old } = await connect();
    await setOAuthPreviewPermission(env.db, registration.client.id, true);
    const create = (token: string, workspace = 'workspace-1') =>
      request('/oauth/previews', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace }),
      });
    expect((await create(old.access_token)).status).toBe(403);
    const { token } = await connect({ scope: 'profile preview:deploy' });
    expect(token.scope).toBe('profile preview:deploy');
    const fetchPolicy = vi.fn(async (_req: Request) => Response.json({ ok: true }));
    vi.spyOn(env.USAGE_COUNTER, 'get').mockReturnValue({ fetch: fetchPolicy } as never);
    const created = await create(token.access_token);
    expect(created.status).toBe(201);
    const preview = await created.json<{ project_id: string }>();
    const policy = fetchPolicy.mock.calls.find(
      ([req]) => new URL(req.url).pathname === '/ensure-project',
    )?.[0];
    expect(await policy?.json()).toMatchObject({ projectId: preview.project_id, userId: user.id });
    expect(
      (await (await create(token.access_token)).json<{ project_id: string }>()).project_id,
    ).toBe(preview.project_id);
    const [row] = await env.db.select().from(projects).where(eq(projects.id, preview.project_id));
    expect(row.preview_client_id).toBe(registration.client.id);
    expect(row.preview_workspace_id).toBe('workspace-1');
    expect(
      (
        await request('/projects/' + row.id + '/secrets', {
          method: 'PUT',
          headers: { Authorization: 'Bearer ' + user.jwt },
          body: '{}',
        })
      ).status,
    ).toBe(403);
    await setOAuthPreviewPermission(env.db, registration.client.id, false);
    expect((await create(token.access_token)).status).toBe(403);
  });
  it('publishes the plan AI logging default when it creates a preview', async () => {
    await setOAuthPreviewPermission(env.db, registration.client.id, true);
    await setPlatformSetting(env.db, PLAN_AI_LOGGING_SETTING, { modes: { free: 'off' } });
    const { token } = await connect({ scope: 'profile preview:deploy' });
    const create = (workspace: string) =>
      request('/oauth/previews', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token.access_token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ workspace }),
      });
    const failing = failAiLoggingWrites(env.ROUTING, 'put');
    expect((await create('logged-preview')).status).toBe(503);
    expect(
      await env.db
        .select()
        .from(projects)
        .where(eq(projects.preview_workspace_id, 'logged-preview')),
    ).toEqual([]);
    failing.mockRestore();
    const created = await create('logged-preview');
    expect(created.status).toBe(201);
    const { project_id } = await created.json<{ project_id: string }>();
    expect(await env.ROUTING.getWithMetadata(aiLoggingKey(project_id))).toMatchObject({
      value: 'off',
      metadata: { mode: 'off' },
    });
  });
  it('pins preview deployment credentials to isolated projects and exact artifacts', async () => {
    await setOAuthPreviewPermission(env.db, registration.client.id, true);
    const { token } = await connect({ scope: 'profile preview:deploy' });
    const headers = {
      Authorization: 'Bearer ' + token.access_token,
      'Content-Type': 'application/json',
    };
    const preview = await (
      await request('/oauth/previews', {
        method: 'POST',
        headers,
        body: JSON.stringify({ workspace: 'checkpoint-app' }),
      })
    ).json<{ project_id: string; url: string }>();
    const production = await createTestProject(env.db, user.id, 'production-app');
    const credential = (id: string, prepared = artifact) =>
      request('/oauth/preview-deployment-requests', {
        method: 'POST',
        headers,
        body: JSON.stringify({ project_id: id, checkpoint: 'abc', artifact: prepared }),
      });
    expect((await credential(production.id)).status).toBe(404);
    expect(
      (
        await credential(
          preview.project_id,
          createDeployArtifact({
            ...artifact,
            manifest: { ...artifact.manifest, bindings: { hyperdrive: ['production'] } },
          }),
        )
      ).status,
    ).toBe(400);
    // The project's Sandbox controller is shared by its deployments, so a
    // preview never gets one.
    const sandboxed = await credential(
      preview.project_id,
      createDeployArtifact({
        ...artifact,
        manifest: {
          ...artifact.manifest,
          sandbox: {
            bindingName: 'SANDBOX',
            className: 'Sandbox',
            containerName: 'sandbox',
            image: 'cloudflare/debian-trixie',
          },
        },
      }),
    );
    expect(sandboxed.status).toBe(400);
    expect(await sandboxed.json()).toMatchObject({
      error_description: expect.stringContaining('containers'),
    });
    const newer = await credential(
      preview.project_id,
      createDeployArtifact({ ...artifact, manifest: { ...artifact.manifest, version: 99 } }),
    );
    expect(newer.status).toBe(400);
    expect(await newer.json()).toMatchObject({
      error: 'invalid_request',
      error_description: expect.stringContaining('void platform upgrade'),
    });
    const issued = await credential(preview.project_id);
    expect(issued.status).toBe(201);
    const approval = await issued.json<{ access_token: string; approval_id: string }>();
    await expect(
      verifyOAuthDeployment(
        env.db,
        approval.approval_id,
        preview.project_id,
        approval.approval_id,
        artifact,
      ),
    ).resolves.toBeUndefined();
    await expect(
      verifyOAuthDeployment(
        env.db,
        approval.approval_id,
        preview.project_id,
        approval.approval_id,
        createDeployArtifact({ ...artifact, workerFiles: { 'index.js': btoa('changed') } }),
      ),
    ).rejects.toThrow();
    const denied = await request('/projects/' + production.id + '/deploy', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + approval.access_token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(artifact),
    });
    expect(denied.status).toBe(403);
    await request('/oauth/revoke', {
      method: 'POST',
      headers: { Authorization: basic(), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: token.access_token }),
    });
    await expect(activeOAuthApproval(env.db, approval.approval_id)).rejects.toThrow();
  });
  it('exchanges one-use launch tickets, isolates origins and strips credentials before serving', async () => {
    await setOAuthPreviewPermission(env.db, registration.client.id, true);
    const { token } = await connect({ scope: 'profile preview:deploy' });
    const headers = {
      Authorization: 'Bearer ' + token.access_token,
      'Content-Type': 'application/json',
    };
    const preview = await (
      await request('/oauth/previews', {
        method: 'POST',
        headers,
        body: JSON.stringify({ workspace: 'ready-app' }),
      })
    ).json<{ project_id: string; url: string }>();
    await env.db
      .update(projects)
      .set({ active_deployment_id: 'ready' })
      .where(eq(projects.id, preview.project_id));
    const launch = await request('/oauth/previews/' + preview.project_id + '/launch', {
      method: 'POST',
      headers,
    });
    expect(launch.status).toBe(200);
    const { url } = await launch.json<{ url: string }>();
    let forwarded: Request | undefined;
    (env as unknown as ApiEnv['Bindings']).PREVIEW_DISPATCH = {
      fetch: async (req: Request) => {
        forwarded = req;
        return new Response('ready', {
          headers: { 'Set-Cookie': 'stolen=1', 'Content-Type': 'text/html' },
        });
      },
    } as Fetcher;
    const serve = '/oauth/preview-serve/' + preview.project_id;
    expect((await request(serve, { headers: { 'X-Void-Preview-URL': preview.url } })).status).toBe(
      401,
    );
    const opened = await request(serve, { headers: { 'X-Void-Preview-URL': url } });
    expect(opened.status).toBe(303);
    expect(opened.headers.get('Location')).toBe(preview.url + '/');
    expect((await request(serve, { headers: { 'X-Void-Preview-URL': url } })).status).toBe(401);
    const cookie = cookies(opened);
    const response = await request(serve, {
      headers: {
        Cookie: cookie,
        'X-Void-Preview-URL': preview.url + '/hello',
        Authorization: 'Bearer do-not-forward',
        'CF-Access-Client-Secret': 'private',
      },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ready');
    expect(forwarded!.url).toBe(preview.url + '/hello');
    expect([...forwarded!.headers.keys()]).not.toContain('cookie');
    expect([...forwarded!.headers.keys()]).not.toContain('authorization');
    expect([...forwarded!.headers.keys()]).not.toContain('cf-access-client-secret');
    expect(response.headers.has('Set-Cookie')).toBe(false);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(response.headers.has('X-Frame-Options')).toBe(false);
    expect(response.headers.get('Content-Security-Policy')).not.toBe("frame-ancestors 'none'");
    expect(
      (
        await request(serve, {
          method: 'POST',
          headers: {
            Cookie: cookie,
            'X-Void-Preview-URL': preview.url,
            Origin: 'https://other-preview.example.com',
          },
          body: 'write',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(serve, {
          headers: { Cookie: cookie, 'X-Void-Preview-URL': 'https://other-preview.example.com/' },
        })
      ).status,
    ).toBe(404);
    await disableOAuthClient(env.db, registration.client.id);
    expect(
      (await request(serve, { headers: { Cookie: cookie, 'X-Void-Preview-URL': preview.url } }))
        .status,
    ).toBe(401);
    delete (env as unknown as ApiEnv['Bindings']).PREVIEW_DISPATCH;
  });
  it.each([false, true])(
    'deploys and replays private previews with readiness capability %s',
    async (ready) => {
      const prepared = createDeployArtifact({
        ...artifact,
        manifest: { ...artifact.manifest, ...(ready && { workerReadiness: true }) },
      });
      await setOAuthPreviewPermission(env.db, registration.client.id, true);
      const { token } = await connect({ scope: 'profile preview:deploy' });
      const headers = {
        Authorization: 'Bearer ' + token.access_token,
        'Content-Type': 'application/json',
      };
      const preview = await (
        await request('/oauth/previews', {
          method: 'POST',
          headers,
          body: JSON.stringify({ workspace: 'deployed-preview' }),
        })
      ).json<{ project_id: string }>();
      const issued = await (
        await request('/oauth/preview-deployment-requests', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            project_id: preview.project_id,
            checkpoint: 'head',
            artifact: prepared,
          }),
        })
      ).json<{ access_token: string; approval_id: string }>();
      mockCfApi();
      const init = {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + issued.access_token,
          'Content-Type': 'application/json',
          'x-void-deploy-idempotency-key': issued.approval_id,
          'x-void-cli-version': '0.20.0',
        },
        body: JSON.stringify({
          manifest: prepared.manifest,
          assetManifest: prepared.assetManifest,
          workerFiles: prepared.workerFiles,
          source: 'connected-app',
          commit: 'head',
        }),
      };
      const deployed = await request('/projects/' + preview.project_id + '/deploy', init);
      expect(deployed.status, await deployed.clone().text()).toBe(200);
      const events = await readAllEvents(deployed);
      expect(events).toContainEqual(expect.objectContaining({ event: 'done' }));
      expect(
        events.filter((event) => (event as { event: string }).event === 'worker_readiness'),
      ).toHaveLength(ready ? 1 : 0);
      const [project] = await env.db
        .select()
        .from(projects)
        .where(eq(projects.id, preview.project_id));
      const routing = JSON.parse((await env.ROUTING.get('preview:' + project.slug))!);
      expect(routing.privatePreview).toBe(true);
      expect(routing.projectId).toBe(preview.project_id);
      const retry = await request('/projects/' + preview.project_id + '/deploy', init);
      expect(await readAllEvents(retry)).toContainEqual(expect.objectContaining({ event: 'done' }));
      expect(JSON.parse((await env.ROUTING.get('preview:' + project.slug))!).privatePreview).toBe(
        true,
      );
    },
  );
  it('invalidates derived grants when the upstream human session is revoked', async () => {
    await importLegacyAuthentication(env.db, env);
    const human = await startTestSession(env.db, {
      userId: user.id,
      connectionId: 'github',
      revision: 1,
      generation: 1,
      audience: 'api',
    });
    user.jwt = human.token;
    const { token } = await connect();
    await revokeConnectionSessions(env.db, 'github');
    expect(
      (
        await request('/oauth/userinfo', {
          headers: { Authorization: 'Bearer ' + token.access_token },
        })
      ).status,
    ).toBe(401);
  });
  it('signs asset segments holding only approved assets', async () => {
    const { token } = await connect();
    const project = await createTestProject(env.db, user.id, 'segment-app');
    const bytes = new TextEncoder().encode('approved');
    const hash = computeAssetHash(bytes.buffer, '/app.js');
    const prepared = createDeployArtifact({
      ...artifact,
      assetManifest: { '/app.js': { blake3: hash, hash, md5: 'a'.repeat(32), size: bytes.length } },
    });
    const flow = await publishApproval(token.access_token, project.slug, prepared);
    const consent = await approve(flow.id, flow.cookie);
    const { access_token: access } = await (
      await exchange(new URL(consent.headers.get('Location')!).searchParams.get('code')!)
    ).json<{ access_token: string }>();
    const segmentUrls = (assetHash: string) =>
      request('/projects/' + project.id + '/deploy/asset-segment-urls', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          segments: [
            {
              sha256: 'b'.repeat(64),
              md5: 'c'.repeat(32),
              size: bytes.length,
              assets: [{ hash: assetHash, size: bytes.length }],
            },
          ],
        }),
      });

    const signed = await segmentUrls(hash);
    expect(signed.status).toBe(200);
    expect(await signed.json()).toMatchObject({ uploads: [expect.any(Object)] });
    expect((await segmentUrls('f'.repeat(32))).status).toBe(403);
  });

  it('never stores a segment whose bytes differ from the approved artifact', async () => {
    const { token } = await connect();
    const project = await createTestProject(env.db, user.id, 'segment-tamper');
    const bytes = new TextEncoder().encode('approved');
    const hash = computeAssetHash(bytes.buffer, '/app.js');
    const prepared = createDeployArtifact({
      ...artifact,
      assetManifest: { '/app.js': { blake3: hash, hash, md5: 'a'.repeat(32), size: bytes.length } },
    });
    const flow = await publishApproval(token.access_token, project.slug, prepared);
    const consent = await approve(flow.id, flow.cookie);
    const { access_token: access } = await (
      await exchange(new URL(consent.headers.get('Location')!).searchParams.get('code')!)
    ).json<{ access_token: string }>();
    const headers = { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' };
    // The same length as the approved bytes, so only BLAKE3 can tell them apart.
    const other = new TextEncoder().encode('imposter');
    const sha256 = createHash('sha256').update(other).digest('hex');
    const signed = await request('/projects/' + project.id + '/deploy/asset-segment-urls', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        segments: [
          {
            sha256,
            md5: createHash('md5').update(other).digest('hex'),
            size: other.length,
            assets: [{ hash, size: bytes.length }],
          },
        ],
      }),
    });
    expect(signed.status).toBe(200);
    const [upload] = (await signed.json<{ uploads: Array<PresignedUpload> }>()).uploads;
    // The bytes hash to their key, so R2 stores them; only BLAKE3 can tell.
    expect((await putPresigned(env.STATIC_ASSETS_R2, upload, other)).status).toBe(200);
    mockCfApi();

    const result = await request('/projects/' + project.id + '/deploy', {
      method: 'POST',
      headers: { ...headers, 'x-void-deploy-idempotency-key': flow.id },
      body: JSON.stringify(prepared),
    });

    expect(await readAllEvents(result)).toContainEqual(
      expect.objectContaining({ event: 'error', message: expect.stringContaining('differs') }),
    );
    // The owner's own deploy of the same build must upload the asset itself.
    const preflight = await request('/projects/' + project.id + '/deploy/preflight', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + user.jwt, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        assetManifest: { '/app.js': { hash, size: bytes.length } },
        assetSegments: true,
      }),
    });
    expect(await preflight.json()).toMatchObject({ needed: ['/app.js'] });
  });

  it('leaves segments the project owner uploaded alone', async () => {
    const { token } = await connect();
    const project = await createTestProject(env.db, user.id, 'owner-segment');
    const shared = packAsset('/app.js', 'shared');
    const ownerOnly = packAsset('/extra.js', 'owner only');
    // The owner uploaded both assets in one segment and has not deployed yet.
    const owner = packSegment([shared, ownerOnly]);
    const ownerUpload = await signSegment(project.id, ownerHeaders(), owner.segment);
    const ownerKey = (await putPresigned(env.STATIC_ASSETS_R2, ownerUpload, owner.bytes)).key;
    // The approval declares only the shared asset and uploads it itself.
    const prepared = createDeployArtifact({ ...artifact, assetManifest: manifestOf([shared]) });
    const { headers, flowId } = await approvedHeaders(token.access_token, project.slug, prepared);
    const own = packSegment([shared]);
    const upload = await signSegment(project.id, headers, own.segment);
    expect((await putPresigned(env.STATIC_ASSETS_R2, upload, own.bytes)).status).toBe(200);
    mockCfApi();

    const result = await request('/projects/' + project.id + '/deploy', {
      method: 'POST',
      headers: { ...headers, 'x-void-deploy-idempotency-key': flowId },
      body: JSON.stringify(prepared),
    });

    expect(await readAllEvents(result)).toContainEqual(expect.objectContaining({ event: 'done' }));
    expect(await env.STATIC_ASSETS_R2.head(ownerKey)).not.toBeNull();
    const [row] = (
      await env.db.execute<{ state: string; locations: number }>(sql`
        SELECT s.state,
          (SELECT count(*)::int FROM asset_locations l WHERE l.segment_id = s.id) AS locations
        FROM asset_segments s WHERE s.key = ${ownerKey}
      `)
    ).rows;
    expect(row).toEqual({ state: 'pending', locations: 2 });
  });

  it('never stores an approval upload it has not read in the owner deploy', async () => {
    const { token } = await connect();
    const project = await createTestProject(env.db, user.id, 'unread-approval');
    const asset = packAsset('/app.js', 'approved');
    const prepared = createDeployArtifact({ ...artifact, assetManifest: manifestOf([asset]) });
    // The owner uploads the asset for its own deploy.
    const owner = packSegment([asset]);
    const ownerUpload = await signSegment(project.id, ownerHeaders(), owner.segment);
    const ownerKey = (await putPresigned(env.STATIC_ASSETS_R2, ownerUpload, owner.bytes)).key;
    // Then an approval declares the same asset over other bytes of its length,
    // which hash to their own key, and never deploys.
    const { headers } = await approvedHeaders(token.access_token, project.slug, prepared);
    const other = new TextEncoder().encode('imposter');
    const lie = {
      sha256: createHash('sha256').update(other).digest('hex'),
      md5: createHash('md5').update(other).digest('hex'),
      size: other.length,
      assets: [{ hash: asset.hash, size: asset.bytes.length }],
    };
    const upload = await signSegment(project.id, headers, lie);
    const lieKey = (await putPresigned(env.STATIC_ASSETS_R2, upload, other)).key;
    mockCfApi();

    const result = await request('/projects/' + project.id + '/deploy', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify(prepared),
    });

    expect(await readAllEvents(result)).toContainEqual(expect.objectContaining({ event: 'done' }));
    const rows = await env.db.execute<{ key: string; state: string }>(sql`
      SELECT key, state FROM asset_segments WHERE project_id = ${project.id}
    `);
    expect(rows.rows).toEqual(
      expect.arrayContaining([
        { key: ownerKey, state: 'stored' },
        { key: lieKey, state: 'pending' },
      ]),
    );
  });

  it("finds an approval's per-asset uploads with a listing, not a HEAD each", async () => {
    const { token } = await connect();
    const project = await createTestProject(env.db, user.id, 'approval-listing');
    const assets = Array.from({ length: 8 }, (_, index) =>
      packAsset('/page-' + index + '.html', 'page ' + index),
    );
    const prepared = createDeployArtifact({ ...artifact, assetManifest: manifestOf(assets) });
    const { headers, flowId } = await approvedHeaders(token.access_token, project.slug, prepared);
    const signed = await request('/projects/' + project.id + '/deploy/upload-urls', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        assets: assets.map((asset) => ({
          blake3: asset.hash,
          md5: createHash('md5').update(asset.bytes).digest('hex'),
          size: asset.bytes.length,
          contentType: 'text/html',
        })),
      }),
    });
    expect(signed.status).toBe(200);
    const { urls } = await signed.json<{ urls: Record<string, PresignedUpload> }>();
    const prefix = presignedKey(urls[assets[0].hash].url).replace(/assets\/[0-9a-f]+$/, 'assets/');
    for (const asset of assets) {
      expect((await putPresigned(env.STATIC_ASSETS_R2, urls[asset.hash], asset.bytes)).status).toBe(
        200,
      );
    }
    const head = vi.spyOn(env.STATIC_ASSETS_R2, 'head');
    const list = vi.spyOn(env.STATIC_ASSETS_R2, 'list');
    mockCfApi();

    const result = await request('/projects/' + project.id + '/deploy', {
      method: 'POST',
      headers: { ...headers, 'x-void-deploy-idempotency-key': flowId },
      body: JSON.stringify(prepared),
    });

    expect(await readAllEvents(result)).toContainEqual(expect.objectContaining({ event: 'done' }));
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ prefix }));
    expect(head.mock.calls.filter(([key]) => key.startsWith(prefix))).toEqual([]);
  });

  it('signs immutable asset uploads and rejects bytes that do not match the approved BLAKE3', async () => {
    const { token } = await connect();
    const project = await createTestProject(env.db, user.id, 'asset-app');
    const bytes = new TextEncoder().encode('approved');
    const hash = computeAssetHash(bytes.buffer, '/app.js');
    const prepared = createDeployArtifact({
      ...artifact,
      assetManifest: { '/app.js': { blake3: hash, hash, md5: 'a'.repeat(32), size: bytes.length } },
    });
    const flow = await publishApproval(token.access_token, project.slug, prepared);
    const consent = await approve(flow.id, flow.cookie);
    const { access_token: access } = await (
      await exchange(new URL(consent.headers.get('Location')!).searchParams.get('code')!)
    ).json<{ access_token: string }>();
    const headers = { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' };
    const upload = await request('/projects/' + project.id + '/deploy/upload-urls', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        assets: [
          { blake3: hash, md5: 'a'.repeat(32), size: bytes.length, contentType: 'text/javascript' },
        ],
      }),
    });
    expect(upload.status).toBe(200);
    const { urls } = await upload.json<{
      urls: Record<string, { url: string; headers: Record<string, string> }>;
    }>();
    expect(urls[hash].headers).toMatchObject({
      'If-None-Match': '*',
      'Content-Length': String(bytes.length),
    });
    expect(new URL(urls[hash].url).searchParams.get('X-Amz-SignedHeaders')).toContain(
      'if-none-match',
    );
    expect(new URL(urls[hash].url).searchParams.get('X-Amz-SignedHeaders')).toContain(
      'content-length',
    );
    const undeclared = await request('/projects/' + project.id + '/deploy/upload-urls', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        assets: [
          {
            blake3: 'f'.repeat(32),
            md5: 'a'.repeat(32),
            size: bytes.length,
            contentType: 'text/javascript',
          },
        ],
      }),
    });
    expect(undeclared.status).toBe(403);
    // R2 checks MD5, not BLAKE3, so an approval's objects go under its own prefix.
    const tamperedKey = presignedKey(urls[hash].url);
    expect(tamperedKey.startsWith('asset-segments/' + project.id + '/approvals/')).toBe(true);
    expect(tamperedKey.endsWith('/assets/' + hash)).toBe(true);
    await env.STATIC_ASSETS_R2.put(tamperedKey, 'tampered');
    mockCfApi();
    const result = await request('/projects/' + project.id + '/deploy', {
      method: 'POST',
      headers: { ...headers, 'x-void-deploy-idempotency-key': flow.id },
      body: JSON.stringify(prepared),
    });
    expect(await readAllEvents(result)).toContainEqual(
      expect.objectContaining({ event: 'error', message: expect.stringContaining('differs') }),
    );
    const retry = await publishApproval(token.access_token, project.slug, prepared);
    const accepted = await approve(retry.id, retry.cookie);
    const renewed = await (
      await exchange(new URL(accepted.headers.get('Location')!).searchParams.get('code')!)
    ).json<{ access_token: string }>();
    // The tampered object was removed, so the app uploads the asset again.
    const reupload = await request('/projects/' + project.id + '/deploy/upload-urls', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + renewed.access_token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        assets: [
          { blake3: hash, md5: 'a'.repeat(32), size: bytes.length, contentType: 'text/javascript' },
        ],
      }),
    });
    expect(reupload.status).toBe(200);
    expect(await env.STATIC_ASSETS_R2.head(tamperedKey)).toBeNull();
    const { urls: retried } = await reupload.json<{ urls: Record<string, PresignedUpload> }>();
    await env.STATIC_ASSETS_R2.put(presignedKey(retried[hash].url), bytes);
    const verified = await request('/projects/' + project.id + '/deploy', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + renewed.access_token,
        'Content-Type': 'application/json',
        'x-void-deploy-idempotency-key': retry.id,
      },
      body: JSON.stringify(prepared),
    });
    expect(await readAllEvents(verified)).toContainEqual(
      expect.objectContaining({ event: 'done' }),
    );
  });
  it.each([false, true])(
    'stops publication when the administrator disables the client during a queued upload (private preview: %s)',
    async (privatePreview) => {
      if (privatePreview) {
        await setOAuthPreviewPermission(env.db, registration.client.id, true);
      }
      const { token } = await connect(privatePreview ? { scope: 'profile preview:deploy' } : {});
      let projectId: string;
      let approvalId: string;
      let access: string;
      if (privatePreview) {
        const headers = {
          Authorization: 'Bearer ' + token.access_token,
          'Content-Type': 'application/json',
        };
        const created = await request('/oauth/previews', {
          method: 'POST',
          headers,
          body: JSON.stringify({ workspace: 'revoked-preview' }),
        });
        projectId = (await created.json<{ project_id: string }>()).project_id;
        const issued = await request('/oauth/preview-deployment-requests', {
          method: 'POST',
          headers,
          body: JSON.stringify({ project_id: projectId, checkpoint: 'abc', artifact }),
        });
        const receipt = await issued.json<{ access_token: string; approval_id: string }>();
        access = receipt.access_token;
        approvalId = receipt.approval_id;
      } else {
        const project = await createTestProject(env.db, user.id, 'revoked-app');
        projectId = project.id;
        const flow = await publishApproval(token.access_token, project.slug);
        const consent = await approve(flow.id, flow.cookie);
        access = (
          await (
            await exchange(new URL(consent.headers.get('Location')!).searchParams.get('code')!)
          ).json<{ access_token: string }>()
        ).access_token;
        approvalId = flow.id;
      }
      mockCfApi({
        uploadWorker: async () => {
          await disableOAuthClient(env.db, registration.client.id);
          return new Response('ok');
        },
      });
      const result = await request('/projects/' + projectId + '/deploy', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + access,
          'Content-Type': 'application/json',
          'x-void-deploy-idempotency-key': approvalId,
        },
        body: JSON.stringify(artifact),
      });
      const events = await readAllEvents(result);
      expect(events.some((event) => (event as { event: string }).event === 'done')).toBe(false);
      expect(events).toContainEqual(expect.objectContaining({ event: 'error' }));
      const [project] = await env.db.select().from(projects).where(eq(projects.id, projectId));
      expect(project.active_deployment_id).toBeNull();
    },
  );
  it('tells a publish request why its manifest was rejected', async () => {
    const { token } = await connect();
    const rejected = await request('/oauth/deployment-requests', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token.access_token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        redirect_uri: redirect,
        state,
        code_challenge: await createCodeChallenge(verifier),
        code_challenge_method: 'S256',
        slug: 'newer-manifest-app',
        checkpoint: 'checkpoint-123',
        artifact: createDeployArtifact({
          ...artifact,
          manifest: { ...artifact.manifest, version: 99 },
        }),
      }),
    });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({
      error: 'invalid_request',
      error_description: expect.stringContaining('void platform upgrade'),
    });
  });
  it('publishes prepared void/live and Sandbox apps, including a changed live class', async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-prepared-live-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const image = `registry.cloudflare.com/account/code-sandbox@sha256:${'a'.repeat(64)}`;
    await mkdir(join(root, 'routes'));
    await mkdir(join(root, 'dist/server'), { recursive: true });
    await mkdir(join(root, 'dist/client'), { recursive: true });
    await writeFile(
      join(root, 'routes/feed.ts'),
      "import { defineLiveStream } from 'void/live'; export const feed = defineLiveStream({ id: 'feed' }); export const GET = () => feed;",
    );
    await writeFile(
      join(root, 'routes/run.ts'),
      "import { getSandbox } from 'void/sandbox'; export const GET = (c) => getSandbox(c.env);",
    );
    const configure = (cloudflare?: object) =>
      writeFile(
        join(root, 'void.config.ts'),
        `export default ${JSON.stringify({ sandbox: { image: './Dockerfile', platformImage: image }, cloudflare })};`,
      );
    await configure();
    await writeFile(
      join(root, 'dist/server/index.js'),
      "export class VoidLiveStreamDurableObject {} export class SandboxV1 {} export default { fetch() { return new Response('ok') } }",
    );
    await writeFile(
      join(root, 'dist/server/wrangler.json'),
      JSON.stringify({ main: 'index.js', compatibility_date: '2026-10-08' }),
    );
    await writeFile(join(root, 'dist/client/index.html'), '<h1>Live</h1>');
    const { token } = await connect();
    const project = await createTestProject(env.db, user.id, 'live-sandbox-app');
    const cf = mockCfApi();
    skipOrphanSweepDelay();
    async function publish() {
      const { artifact: prepared, assets } = await prepareDeployArtifact(root);
      const { headers, flowId, html } = await approvedHeaders(
        token.access_token,
        project.slug,
        prepared,
      );
      expect(html).toContain('Resources: sandbox, live.');
      const { segment, bytes } = packSegment(
        Object.entries(prepared.assetManifest).map(([path, entry]) => ({
          path,
          hash: entry.blake3,
          bytes: Uint8Array.from(atob(assets[path]), (char) => char.charCodeAt(0)),
        })),
      );
      const upload = await signSegment(project.id, headers, segment);
      expect((await putPresigned(env.STATIC_ASSETS_R2, upload, bytes)).status).toBe(200);
      const result = await request('/projects/' + project.id + '/deploy', {
        method: 'POST',
        headers: { ...headers, 'x-void-deploy-idempotency-key': flowId },
        body: JSON.stringify(prepared),
      });
      return readAllEvents(result) as Promise<Array<{ event: string; message?: string }>>;
    }
    // Every deployment is its own script, so look up the active one.
    async function activeScript() {
      const [{ active_deployment_id: id }] = await env.db
        .select()
        .from(projects)
        .where(eq(projects.id, project.id));
      return cf.state.hostScripts.get(`user-${project.slug}-${id}`)!;
    }

    expect(await publish()).toContainEqual(expect.objectContaining({ event: 'done' }));
    const first = await activeScript();
    const liveStorage = (script: typeof first, name: string) =>
      script.bindings.find((binding) => binding.name === name)?.namespace_id;
    const storage = liveStorage(first, 'VOID_LIVE');
    expect(storage).toContain('VoidLiveStreamDurableObject');
    expect(first.bindings).toContainEqual(
      expect.objectContaining({ type: 'service', name: '__VOID_SANDBOX' }),
    );
    // The class runs in its own script, so the application script creates none.
    expect(first.metadata.migrations).toBeUndefined();
    // The Sandbox controller runs the pushed image the artifact references.
    expect(
      [...cf.state.hostScripts.values()].flatMap(
        (script) => (script.metadata.containers as Array<unknown> | undefined) ?? [],
      ),
    ).toContainEqual(expect.objectContaining({ images: { default: image } }));

    expect(await publish()).toContainEqual(expect.objectContaining({ event: 'done' }));
    const second = await activeScript();
    expect(second).not.toBe(first);
    // An open stream and the topics it follows stay reachable from the new deployment.
    expect(liveStorage(second, 'VOID_LIVE')).toBe(storage);

    // A build with other live names exports another class, which gets its own script.
    const className = 'VoidLiveStreamDurableObject_a1b2c3d4';
    await configure({
      durable_objects: { bindings: [{ name: 'VOID_LIVE_a1b2c3d4', class_name: className }] },
    });
    expect(await publish()).toContainEqual(expect.objectContaining({ event: 'done' }));
    const third = await activeScript();
    expect(liveStorage(third, 'VOID_LIVE_a1b2c3d4')).toContain(className);
    expect(liveStorage(third, 'VOID_LIVE')).toBeUndefined();
  });
  it("lets an app read why the certificate of routing.subdomains wasn't checked, and publish", async () => {
    const root = await mkdtemp(join(tmpdir(), 'void-prepared-subdomains-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'dist'));
    await writeFile(join(root, 'dist/index.html'), '<h1>Previews</h1>');
    await writeFile(
      join(root, 'void.config.ts'),
      "export default { inference: { appType: 'static' }, routing: { subdomains: true } };",
    );
    const { artifact: prepared, assets } = await prepareDeployArtifact(root);
    const { token } = await connect();
    const project = await createTestProject(env.db, user.id, 'previews');
    mockCfApi();
    const cloudflare = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) =>
      new URL(input instanceof Request ? input.url : input).pathname.endsWith('/certificate_packs')
        ? Response.json(
            { success: false, errors: [{ code: 9109, message: 'Invalid access token' }] },
            { status: 403 },
          )
        : cloudflare(input, init),
    );
    const { headers, flowId } = await approvedHeaders(token.access_token, project.slug, prepared);
    const { segment, bytes } = packSegment(
      Object.entries(prepared.assetManifest).map(([path, entry]) => ({
        path,
        hash: entry.blake3,
        bytes: Uint8Array.from(atob(assets[path]), (char) => char.charCodeAt(0)),
      })),
    );
    const upload = await signSegment(project.id, headers, segment);
    expect((await putPresigned(env.STATIC_ASSETS_R2, upload, bytes)).status).toBe(200);

    const inspected = await request('/projects/' + project.id + '/deploy/subdomains', { headers });
    expect(inspected.status).toBe(200);
    expect(await inspected.json()).toEqual({
      hostname: '*.previews.void.app',
      certificateWarning: expect.stringContaining('SSL and Certificates: Read'),
    });
    const result = await request('/projects/' + project.id + '/deploy', {
      method: 'POST',
      headers: { ...headers, 'x-void-deploy-idempotency-key': flowId },
      body: JSON.stringify(prepared),
    });
    expect(await readAllEvents(result)).toContainEqual(expect.objectContaining({ event: 'done' }));
    const route = await env.ROUTING.get(project.slug);
    expect(JSON.parse(route ?? '{}')).toMatchObject({ subdomains: true });
  });
  it('keeps connected-app Worker modules inside the approved artifact', async () => {
    const { token } = await connect();
    const project = await createTestProject(env.db, user.id, 'static-approved-app');
    // A static artifact: its approval digest commits to no Worker modules.
    const prepared = createDeployArtifact({ manifest: artifact.manifest, assetManifest: {} });
    const flow = await publishApproval(token.access_token, project.slug, prepared);
    const consent = await approve(flow.id, flow.cookie);
    const { access_token: access } = await (
      await exchange(new URL(consent.headers.get('Location')!).searchParams.get('code')!)
    ).json<{ access_token: string }>();
    const headers = { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' };
    const module = { name: 'index.js', size: 18, sha256: 'a'.repeat(64) };
    const urls = await request('/projects/' + project.id + '/deploy/worker-upload-urls', {
      method: 'POST',
      headers,
      body: JSON.stringify({ modules: [module] }),
    });
    expect(urls.status).toBe(403);
    const cf = mockCfApi();
    const deploy = await request('/projects/' + project.id + '/deploy', {
      method: 'POST',
      headers: { ...headers, 'x-void-deploy-idempotency-key': flow.id },
      body: JSON.stringify({
        ...prepared,
        workerInput: { id: crypto.randomUUID(), modules: [module] },
      }),
    });
    expect(deploy.status).toBe(403);
    expect(await deploy.json()).toMatchObject({ message: expect.stringContaining('workerFiles') });
    expect(cf).not.toHaveBeenCalled();
  });
  it('registers and disables clients through the administrator UI with an audit trail', async () => {
    const admin = await createTestUser(env.db, 'administrator', 'github', 'admin', 'free', 'admin');
    const input = new URLSearchParams({
      name: 'Registered app',
      operator: 'Provider',
      redirectUris: redirect,
      publish: 'true',
    });
    const headers = {
      Origin: origin,
      Cookie: 'admin_token=' + admin.adminJwt,
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-VoidPages': 'true',
    };
    expect(
      (
        await request('/admin/connected-apps', {
          method: 'POST',
          headers: { ...headers, Cookie: 'admin_token=' + user.adminJwt },
          body: input,
        })
      ).status,
    ).not.toBe(200);
    expect(
      (
        await request('/admin/connected-apps', {
          method: 'POST',
          headers: { ...headers, Origin: 'https://evil.example.com' },
          body: input,
        })
      ).status,
    ).toBe(403);
    const response = await request('/admin/connected-apps', {
      method: 'POST',
      headers,
      body: input,
    });
    expect(response.status).toBe(200);
    const page = await response.json<{
      props: { credentials: { clientId: string; clientSecret: string } };
    }>();
    const { clientId, clientSecret } = page.props.credentials;
    const [stored] = await env.db.select().from(oauthClients).where(eq(oauthClients.id, clientId));
    expect(stored.secret_hash).not.toBe(clientSecret);
    const listed = await request('/admin/connected-apps', { headers });
    expect(await listed.text()).not.toContain(clientSecret);
    expect(
      (await request('/admin/connected-apps/' + clientId + '/disable', { method: 'POST', headers }))
        .status,
    ).toBe(302);
    const events = await env.db
      .select()
      .from(operatorEvents)
      .where(eq(operatorEvents.user_id, admin.id));
    expect(events.map((event) => event.status)).toEqual(['success', 'success']);
    expect(JSON.stringify(events)).not.toContain(clientSecret);
  });
  it('keeps the account-token login bridge on Void’s own domain', async () => {
    const params = new URLSearchParams({
      client_id: registration.client.id,
      redirect_uri: redirect,
      response_type: 'code',
      scope: 'profile',
      state,
      code_challenge: await createCodeChallenge(verifier),
      code_challenge_method: 'S256',
    });
    const started = await request('/oauth/authorize?' + params);
    const html = await started.text();
    const requestId = html.match(/\/oauth\/login\?request=([^&"]+)/)![1];
    const proof = cookies(started);
    const bridge = await request('/oauth/login?request=' + requestId + '&provider=github', {
      headers: { Cookie: proof },
    });
    const login = await app.fetch(
      new Request(bridge.headers.get('Location')!, { headers: { Cookie: proof } }),
      env,
      ctx,
    );
    expect(login.status).toBe(302);
    const provider = new URL(login.headers.get('Location')!);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes('github.com/login/oauth/access_token')) {
          return Response.json({ access_token: 'github-test-token' });
        }
        if (url.endsWith('/user/emails')) {
          return Response.json([{ email: 'alice@example.com', primary: true, verified: true }]);
        }
        if (url.endsWith('/user')) {
          return Response.json({ id: 12_345, login: 'alice', email: null });
        }
        throw new Error('Unexpected provider URL');
      }),
    );
    const callback = await request(
      '/auth/callback?code=github-code&state=' +
        encodeURIComponent(provider.searchParams.get('state')!),
      { headers: { Cookie: proof + '; ' + cookies(login) } },
    );
    expect(callback.status, await callback.clone().text()).toBe(302);
    const target = new URL(callback.headers.get('Location')!);
    expect(target.origin).toBe(origin);
    expect(target.pathname).toBe('/oauth/login/callback');
    expect(target.searchParams.has('token')).toBe(false);
    const signedIn = await app.fetch(new Request(target, { headers: { Cookie: proof } }), env, ctx);
    expect(signedIn.status).toBe(302);
    const session = signedIn.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith('__Host-void_oauth_user='));
    for (const attribute of ['Path=/;', 'HttpOnly', 'Secure']) {
      expect(session).toContain(attribute);
    }
    // Signing in removes the cookie an earlier release saved under the old name and path.
    expect(signedIn.headers.getSetCookie()).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^void_oauth_user=;.*Max-Age=0.*Path=\/oauth/),
      ]),
    );
    const consent = await request('/oauth/authorize?request=' + requestId, {
      headers: { Cookie: proof + '; ' + cookies(signedIn) },
    });
    expect(await consent.text()).toContain('Connect application');
    // An app on the parent domain can set the unprefixed name, so a valid session there is ignored.
    const planted = await request('/oauth/authorize?request=' + requestId, {
      headers: { Cookie: `${proof}; ${session!.split(';')[0].replace('__Host-', '')}` },
    });
    const signIn = await planted.text();
    expect(signIn).not.toContain('Connect application');
    expect(signIn).toContain('/oauth/login?request=' + requestId);
  });
  it('returns only identity and rejects the grant on account and administrator APIs', async () => {
    const { token } = await connect();
    expect(token.scope).toBe('profile');
    expect(token.expires_in).toBeLessThanOrEqual(3600);
    const identity = await request('/oauth/userinfo', {
      headers: { Authorization: 'Bearer ' + token.access_token },
    });
    expect(await identity.json()).toEqual({
      sub: user.id,
      preferred_username: 'alice',
      scope: 'profile',
    });
    for (const path of ['/me', '/projects', '/admin/projects']) {
      const response = await request(path, {
        headers: { Authorization: 'Bearer ' + token.access_token },
      });
      expect(response.status).not.toBe(200);
    }
    env.DEV_AUTH_BYPASS = 'true';
    expect(
      (await request('/projects', { headers: { Authorization: 'Bearer ' + token.access_token } }))
        .status,
    ).toBe(401);
  });
  it('requires exact redirects, S256, state, and permitted scopes', async () => {
    const invalid: Array<Record<string, string>> = [
      { redirect_uri: redirect + '?host=evil' },
      { scope: 'deploy:approve' },
      { state: 'short' },
      { code_challenge_method: 'plain' },
      { redirect_uri: 'https://evil.example.com/auth/callback' },
    ];
    for (const extra of invalid) {
      expect((await authorize(extra)).response.status).toBe(400);
    }
  });
  it('authenticates the client and checks PKCE before consuming a single-use code', async () => {
    const flow = await authorize();
    const consent = await approve(flow.id!, flow.cookie);
    const code = new URL(consent.headers.get('Location')!).searchParams.get('code')!;
    expect(
      (await exchange(code, {}, 'Basic ' + btoa(registration.client.id + ':wrong'))).status,
    ).toBe(401);
    expect((await exchange(code, { code_verifier: 'x'.repeat(64) })).status).toBe(400);
    expect((await exchange(code, { redirect_uri: redirect + '/' })).status).toBe(400);
    expect((await exchange(code)).status).toBe(200);
    expect((await exchange(code)).status).toBe(400);
  });
  it('requires the browser proof and Void origin for consent and honors cancellation', async () => {
    const flow = await authorize();
    expect((await approve(flow.id!, '__Host-void_oauth_user=' + user.jwt)).status).toBe(403);
    const csrf = await request('/oauth/approve', {
      method: 'POST',
      headers: {
        Origin: 'https://evil.example.com',
        Cookie: flow.cookie,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ request: flow.id!, decision: 'approve' }),
    });
    expect(csrf.status).toBe(403);
    const denied = await approve(flow.id!, flow.cookie, 'deny');
    expect(new URL(denied.headers.get('Location')!).searchParams.get('error')).toBe(
      'access_denied',
    );
    expect(await env.db.select().from(oauthGrants)).toHaveLength(0);
  });
  it('revokes grants on disconnect, client disablement, and account suspension', async () => {
    const first = await connect();
    const revoked = await request('/oauth/revoke', {
      method: 'POST',
      headers: { Authorization: basic(), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: first.token.access_token }),
    });
    expect(revoked.status).toBe(200);
    expect(
      (
        await request('/oauth/userinfo', {
          headers: { Authorization: 'Bearer ' + first.token.access_token },
        })
      ).status,
    ).toBe(401);
    const second = await connect();
    await env.db.update(users).set({ suspended_reason: 'admin' }).where(eq(users.id, user.id));
    expect(
      (
        await request('/oauth/userinfo', {
          headers: { Authorization: 'Bearer ' + second.token.access_token },
        })
      ).status,
    ).toBe(401);
    await env.db.update(users).set({ suspended_reason: null }).where(eq(users.id, user.id));
    const pending = await authorize();
    await disableOAuthClient(env.db, registration.client.id);
    expect(
      (
        await request('/oauth/userinfo', {
          headers: { Authorization: 'Bearer ' + second.token.access_token },
        })
      ).status,
    ).toBe(401);
    expect((await approve(pending.id!, pending.cookie)).status).not.toBe(302);
  });
  it('mints a refresh token on connect, rotates it on use, and invalidates the prior access token', async () => {
    const { token } = await connect();
    expect(token.refresh_token).toBeTruthy();
    const refreshed = await refresh(token.refresh_token);
    expect(refreshed.status).toBe(200);
    const next = await refreshed.json<{
      access_token: string;
      refresh_token: string;
      scope: string;
      expires_in: number;
    }>();
    expect(next.access_token).not.toBe(token.access_token);
    expect(next.refresh_token).not.toBe(token.refresh_token);
    expect(next.scope).toBe('profile');
    expect(
      (
        await request('/oauth/userinfo', {
          headers: { Authorization: 'Bearer ' + token.access_token },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await request('/oauth/userinfo', {
          headers: { Authorization: 'Bearer ' + next.access_token },
        })
      ).status,
    ).toBe(200);
  });
  it('detects refresh token reuse and revokes the whole grant', async () => {
    const { token } = await connect();
    const first = await refresh(token.refresh_token);
    expect(first.status).toBe(200);
    const firstBody = await first.json<{ access_token: string; refresh_token: string }>();
    // Replaying the already-rotated refresh token is treated as theft.
    const replay = await refresh(token.refresh_token);
    expect(replay.status).toBe(400);
    expect(await replay.json<{ error: string }>()).toMatchObject({ error: 'invalid_grant' });
    // The entire grant family is now revoked, including the token issued by the first refresh.
    const second = await refresh(firstBody.refresh_token);
    expect(second.status).toBe(400);
    expect(
      (
        await request('/oauth/userinfo', {
          headers: { Authorization: 'Bearer ' + firstBody.access_token },
        })
      ).status,
    ).toBe(401);
  });
  it('serializes concurrent redemptions of one refresh token', async () => {
    const { token } = await connect();
    const responses = await Promise.all([
      refresh(token.refresh_token),
      refresh(token.refresh_token),
    ]);
    expect(responses.map((response) => response.status).sort((a, b) => a - b)).toEqual([200, 400]);
    // The second redemption is reuse, so the grant it raced is revoked.
    const [grant] = await env.db.select().from(oauthGrants);
    expect(grant.revoked_at).not.toBeNull();
  });
  it.runIf(Boolean(process.env.VOID_TEST_DATABASE_URL))(
    'lets exactly one of many concurrent PostgreSQL redemptions rotate the token',
    async () => {
      const { token } = await connect();
      const responses = await Promise.all(
        Array.from({ length: 6 }, () => refresh(token.refresh_token)),
      );
      const statuses = responses.map((response) => response.status).sort((a, b) => a - b);
      expect(statuses).toEqual([200, 400, 400, 400, 400, 400]);
      expect(
        await env.db.select().from(oauthRefreshTokens).where(isNull(oauthRefreshTokens.used_at)),
      ).toHaveLength(1);
    },
  );
  it('rejects an unknown or garbage refresh token', async () => {
    expect((await refresh('not-a-real-refresh-token')).status).toBe(400);
  });
  it('enforces an absolute refresh lifetime that rotation cannot extend', async () => {
    const { token } = await connect();
    const [first] = await env.db.select().from(oauthRefreshTokens);
    const [grant] = await env.db.select().from(oauthGrants);
    expect(Date.parse(first.expires_at)).toBeLessThanOrEqual(grant.session.exp * 1000);
    const rotated = await (
      await refresh(token.refresh_token)
    ).json<{
      refresh_token: string;
    }>();
    const [next] = await env.db
      .select()
      .from(oauthRefreshTokens)
      .where(isNull(oauthRefreshTokens.used_at));
    expect(next.id).not.toBe(first.id);
    expect(next.expires_at).toBe(first.expires_at);
    await env.db
      .update(oauthRefreshTokens)
      .set({ expires_at: new Date(Date.now() - 1000).toISOString() })
      .where(eq(oauthRefreshTokens.id, next.id));
    expect((await refresh(rotated.refresh_token)).status).toBe(400);
  });
  it('refreshes after the access token has expired', async () => {
    const { token } = await connect();
    await env.db.update(oauthGrants).set({ expires_at: new Date(Date.now() - 1000).toISOString() });
    const userinfo = (accessToken: string) =>
      request('/oauth/userinfo', { headers: { Authorization: 'Bearer ' + accessToken } });
    expect((await userinfo(token.access_token)).status).toBe(401);
    const refreshed = await refresh(token.refresh_token);
    expect(refreshed.status).toBe(200);
    const next = await refreshed.json<{ access_token: string; expires_in: number }>();
    expect(next.expires_in).toBeGreaterThan(3000);
    expect((await userinfo(next.access_token)).status).toBe(200);
  });
  it('keeps the refresh token usable when a refresh is rejected', async () => {
    const { token } = await connect();
    const rejected = await refresh(token.refresh_token, { scope: 'preview:deploy' });
    expect(rejected.status).toBe(400);
    expect(await rejected.json<{ error: string }>()).toMatchObject({
      error: 'invalid_scope',
    });
    expect((await refresh(token.refresh_token)).status).toBe(200);
  });
  it('keeps refreshable grants through housekeeping and lists them as connected', async () => {
    const { token } = await connect();
    const longAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    await env.db.update(oauthGrants).set({ expires_at: longAgo });
    const connections = async () =>
      (
        await request('/oauth/connections', {
          headers: { Cookie: '__Host-void_oauth_user=' + user.jwt },
        })
      ).text();
    const [grant] = await env.db.select().from(oauthGrants);
    expect(await connections()).toContain(grant.id);
    await purgeExpiredOAuthRequests(env.db);
    expect(await env.db.select().from(oauthGrants)).toHaveLength(1);
    const refreshed = await (
      await refresh(token.refresh_token)
    ).json<{
      refresh_token: string;
    }>();

    await env.db.update(oauthGrants).set({ expires_at: longAgo });
    await env.db.update(oauthRefreshTokens).set({ expires_at: longAgo });
    expect(await connections()).not.toContain(grant.id);
    await purgeExpiredOAuthRequests(env.db);
    expect(await env.db.select().from(oauthGrants)).toHaveLength(0);
    expect(await env.db.select().from(oauthRefreshTokens)).toHaveLength(0);
    expect((await refresh(refreshed.refresh_token)).status).toBe(400);

    // A disconnected grant is removed even while its refresh token is unexpired.
    const disconnected = await connect();
    await env.db.update(oauthGrants).set({ expires_at: longAgo, revoked_at: longAgo });
    await purgeExpiredOAuthRequests(env.db);
    expect(await env.db.select().from(oauthGrants)).toHaveLength(0);
    expect((await refresh(disconnected.token.refresh_token)).status).toBe(400);
  });
  it('narrows scope on refresh and does not let a later refresh widen it back', async () => {
    await setOAuthPreviewPermission(env.db, registration.client.id, true);
    const { token } = await connect({ scope: 'profile preview:deploy' });
    expect(token.scope).toBe('profile preview:deploy');
    const narrowed = await refresh(token.refresh_token, { scope: 'profile' });
    expect(narrowed.status).toBe(200);
    const narrowedBody = await narrowed.json<{ refresh_token: string; scope: string }>();
    expect(narrowedBody.scope).toBe('profile');
    const widenAttempt = await refresh(narrowedBody.refresh_token, {
      scope: 'profile preview:deploy',
    });
    expect(widenAttempt.status).toBe(400);
    const [grant] = await env.db.select().from(oauthGrants);
    expect(grant.scopes).toEqual(['profile']);
  });
  it('rejects a refresh token presented to a different client without spending it', async () => {
    const { token } = await connect();
    const other = await registerOAuthClient(env.db, {
      name: 'Other app',
      operator: 'Other operator',
      redirectUris: [redirect],
      scopes: ['profile'],
    });
    const otherBasic = 'Basic ' + btoa(other.client.id + ':' + other.clientSecret);
    expect((await refresh(token.refresh_token, {}, otherBasic)).status).toBe(400);
    const rotated = await refresh(token.refresh_token);
    expect(rotated.status).toBe(200);
    // Another client presenting the rotated-out token does not revoke the grant.
    expect((await refresh(token.refresh_token, {}, otherBasic)).status).toBe(400);
    const { refresh_token } = await rotated.json<{ refresh_token: string }>();
    expect((await refresh(refresh_token)).status).toBe(200);
  });
  it('blocks refresh once the grant is revoked, client disabled, account suspended, or the session is invalidated', async () => {
    const disconnected = await connect();
    await request('/oauth/revoke', {
      method: 'POST',
      headers: { Authorization: basic(), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: disconnected.token.access_token }),
    });
    expect((await refresh(disconnected.token.refresh_token)).status).toBe(400);

    const suspended = await connect();
    await env.db.update(users).set({ suspended_reason: 'admin' }).where(eq(users.id, user.id));
    expect((await refresh(suspended.token.refresh_token)).status).toBe(400);
    await env.db.update(users).set({ suspended_reason: null }).where(eq(users.id, user.id));
    // The rejected refresh did not spend the token.
    expect((await refresh(suspended.token.refresh_token)).status).toBe(200);

    const disabled = await connect();
    await disableOAuthClient(env.db, registration.client.id);
    expect((await refresh(disabled.token.refresh_token)).status).toBe(401);
    registration = await registerOAuthClient(env.db, {
      name: 'Vibevoid',
      operator: 'App operator',
      redirectUris: [redirect],
      scopes: ['profile', 'deploy:approve'],
    });

    await importLegacyAuthentication(env.db, env);
    const human = await startTestSession(env.db, {
      userId: user.id,
      connectionId: 'github',
      revision: 1,
      generation: 1,
      audience: 'api',
    });
    user.jwt = human.token;
    const bySession = await connect();
    await revokeConnectionSessions(env.db, 'github');
    expect((await refresh(bySession.token.refresh_token)).status).toBe(400);
  });
  it('revokes a refresh token (and its grant) through the revocation endpoint', async () => {
    const { token } = await connect();
    const revoked = await request('/oauth/revoke', {
      method: 'POST',
      headers: { Authorization: basic(), 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: token.refresh_token }),
    });
    expect(revoked.status).toBe(200);
    expect((await refresh(token.refresh_token)).status).toBe(400);
    expect(
      (
        await request('/oauth/userinfo', {
          headers: { Authorization: 'Bearer ' + token.access_token },
        })
      ).status,
    ).toBe(401);
  });
  it('never issues a refresh token for a publish (deploy:approve) credential', async () => {
    const { token } = await connect();
    const project = await createTestProject(env.db, user.id, 'no-refresh-app');
    const flow = await publishApproval(token.access_token, project.slug);
    const consent = await approve(flow.id, flow.cookie);
    const code = new URL(consent.headers.get('Location')!).searchParams.get('code')!;
    const exchanged = await exchange(code, {}, basic());
    expect(exchanged.status).toBe(200);
    const body = await exchanged.json<{ scope: string; refresh_token?: string }>();
    expect(body.scope).toBe('deploy:approve');
    expect(body.refresh_token).toBeUndefined();
  });
  it('advertises the refresh_token grant in authorization server metadata', async () => {
    const metadata = await request('/.well-known/oauth-authorization-server');
    const body = await metadata.json<{ grant_types_supported: Array<string> }>();
    expect(body.grant_types_supported).toContain('refresh_token');
  });
  it('requires approval by the grant owner and limits a publish to the chosen artifact and project', async () => {
    const { token } = await connect();
    const project = await createTestProject(env.db, user.id, 'approved-app');
    const flow = await publishApproval(token.access_token, project.slug);
    const bob = await createTestUser(env.db, 'bob');
    expect((await approve(flow.id, flow.cookie.replace(user.jwt, bob.jwt))).status).toBe(403);
    const consent = await approve(flow.id, flow.cookie);
    expect(consent.status).toBe(302);
    const code = new URL(consent.headers.get('Location')!).searchParams.get('code')!;
    const response = await exchange(code);
    expect(response.status, await response.clone().text()).toBe(200);
    const deployment = await response.json<{
      access_token: string;
      project_id: string;
      approval_id: string;
    }>();
    expect(deployment.project_id).toBe(project.id);
    expect(deployment.approval_id).toBe(flow.id);
    const headers = { Authorization: 'Bearer ' + deployment.access_token };
    for (const path of [
      '/projects',
      '/projects/' + project.id + '/secrets',
      '/projects/' + project.id + '/tokens',
      '/projects/other',
    ]) {
      expect((await request(path, { headers })).status).toBe(403);
    }
    await expect(
      verifyOAuthDeployment(
        env.db,
        flow.id,
        project.id,
        flow.id,
        artifact as unknown as Record<string, unknown>,
      ),
    ).resolves.toBeUndefined();
    await expect(
      verifyOAuthDeployment(
        env.db,
        flow.id,
        project.id,
        'different',
        artifact as unknown as Record<string, unknown>,
      ),
    ).rejects.toThrow('one deployment');
    await expect(
      verifyOAuthDeployment(env.db, flow.id, project.id, flow.id, {
        ...artifact,
        workerFiles: { 'index.js': btoa('different worker') },
      }),
    ).rejects.toThrow('differs');
    const mismatch = await request('/projects/' + project.id + '/deploy', {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/json',
        'x-void-deploy-idempotency-key': flow.id,
      },
      body: JSON.stringify({ ...artifact, workerFiles: { 'index.js': btoa('changed') } }),
    });
    expect(mismatch.status).toBe(403);
    await disableOAuthClient(env.db, registration.client.id);
    await expect(activeOAuthApproval(env.db, flow.id)).rejects.toThrow();
    expect((await request('/projects/' + project.id, { headers })).status).toBe(401);
  });
  it('creates no project for a refused approval of a new slug', async () => {
    const { token } = await connect();
    const bob = await createTestUser(env.db, 'bob');
    const stolen = await publishApproval(token.access_token, 'stolen-new-slug');
    expect((await approve(stolen.id, stolen.cookie.replace(user.jwt, bob.jwt))).status).toBe(403);
    const revoked = await publishApproval(token.access_token, 'revoked-new-slug');
    await env.db.update(oauthGrants).set({ revoked_at: new Date().toISOString() });
    expect((await approve(revoked.id, revoked.cookie)).status).toBe(401);
    expect(await env.db.select().from(projects)).toEqual([]);
  });
  it('keeps the taken-slug error when the slug is another project’s email alias', async () => {
    const { token } = await connect();
    const other = await createTestProject(env.db, user.id, 'alias-owner');
    await env.db
      .update(projects)
      .set({ email_alias: 'alias-slug' })
      .where(eq(projects.id, other.id));
    const flow = await publishApproval(token.access_token, 'alias-slug');
    const response = await approve(flow.id, flow.cookie);
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('This project slug is already taken.');
  });
  it('leaves no AI logging policy behind for a new project when approval fails', async () => {
    await setPlatformSetting(env.db, PLAN_AI_LOGGING_SETTING, { modes: { free: 'off' } });
    const { token } = await connect();
    const flow = await publishApproval(token.access_token, 'approval-fails');
    await env.db.execute(sql`
      CREATE FUNCTION fail_oauth_approval() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'approval write failed'; END $$
    `);
    await env.db.execute(sql`
      CREATE TRIGGER fail_oauth_approval BEFORE UPDATE ON oauth_requests
      FOR EACH ROW WHEN (NEW.approved_at IS NOT NULL) EXECUTE FUNCTION fail_oauth_approval()
    `);
    onTestFinished(async () => {
      await env.db.execute(sql`DROP TRIGGER IF EXISTS fail_oauth_approval ON oauth_requests`);
      await env.db.execute(sql`DROP FUNCTION IF EXISTS fail_oauth_approval()`);
    });
    const prefix = aiLoggingKey('');
    const policies = async () =>
      (await env.ROUTING.list({ prefix })).keys.map((key) => key.name.slice(prefix.length));
    const before = new Set(await policies());
    expect((await approve(flow.id, flow.cookie)).status).not.toBe(302);
    const ids = new Set((await env.db.select().from(projects)).map((project) => project.id));
    expect((await policies()).filter((id) => !before.has(id) && !ids.has(id))).toEqual([]);
  });
  it('registers the owner address for a project created by an approval', async () => {
    await env.db.update(users).set({ email: 'alice@example.com' }).where(eq(users.id, user.id));
    const { token } = await connect();
    const flow = await publishApproval(token.access_token, 'approval-email');
    mockCfApi();
    const inner = globalThis.fetch;
    // Cloudflare answers after the approval response, as it does in production.
    let respond!: () => void;
    const responded = new Promise<void>((resolve) => {
      respond = resolve;
    });
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (
        !String(input instanceof Request ? input.url : input).includes('/email/routing/addresses')
      ) {
        return inner(input, init);
      }
      await responded;
      return Response.json({
        success: true,
        errors: [],
        messages: [],
        result: { tag: 'cf-tag-approval', email: 'alice@example.com', verified: null },
      });
    });
    const pending: Array<Promise<unknown>> = [];
    const collecting = {
      waitUntil: (promise: Promise<unknown>) => pending.push(promise),
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    const consent = await app.fetch(
      new Request(origin + '/oauth/approve', {
        method: 'POST',
        headers: {
          Origin: origin,
          Cookie: flow.cookie,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ request: flow.id, decision: 'approve' }),
      }),
      {
        ...env,
        EMAIL_GATEWAY_ORIGIN: 'https://void-email-gateway-staging.voidzer0.workers.dev',
        EMAIL_SENDER_DOMAIN: 'mail.voidcloud.dev',
      },
      collecting,
    );
    expect(consent.status).toBe(302);
    respond();
    await Promise.all(pending);
    const [project] = await env.db
      .select()
      .from(projects)
      .where(eq(projects.slug, 'approval-email'));
    expect(
      await env.db
        .select()
        .from(emailDestinations)
        .where(eq(emailDestinations.project_id, project.id)),
    ).toMatchObject([{ address: 'alice@example.com', status: 'pending' }]);
  });
  it('deploys the approved artifact and preserves its receipt on a retry', async () => {
    const { token } = await connect();
    const project = await createTestProject(env.db, user.id, 'published-app');
    const flow = await publishApproval(token.access_token, project.slug);
    const consent = await approve(flow.id, flow.cookie);
    const code = new URL(consent.headers.get('Location')!).searchParams.get('code')!;
    const { access_token: access } = await (
      await exchange(code)
    ).json<{
      access_token: string;
    }>();
    mockCfApi();
    const init = {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + access,
        'Content-Type': 'application/json',
        'x-void-deploy-idempotency-key': flow.id,
      },
      body: JSON.stringify({ ...artifact, source: 'connected-app', commit: 'checkpoint-123' }),
    };
    const response = await request('/projects/' + project.id + '/deploy', init);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await readAllEvents(response)).toContainEqual(
      expect.objectContaining({ event: 'done' }),
    );
    const retry = await request('/projects/' + project.id + '/deploy', init);
    expect(retry.status).toBe(200);
    expect(await readAllEvents(retry)).toContainEqual(expect.objectContaining({ event: 'done' }));
    const rows = await env.db.select().from(oauthRequests).where(eq(oauthRequests.id, flow.id));
    expect(rows[0]?.consumed_at).toBeTruthy();
  });
});
