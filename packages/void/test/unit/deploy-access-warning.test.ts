import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { MockInstance } from 'vite-plus/test';
import type { PlatformClient, ProjectZeroTrustResponse } from '../../src/cli/client.ts';
import { runFullDeploy } from '../../src/cli/deploy-managed-full.ts';
import { log } from '../../src/cli/output.ts';
import type { VoidConfig } from '../../src/config.ts';
import { isolateVoidHome } from '../helpers/temp-void-home.ts';

const { upload } = vi.hoisted(() => ({
  upload: vi.fn(async () => ({
    event: 'done' as const,
    deployment: 'dep_test',
    url: 'https://test-app-b.apps.example.com',
    workers: 1,
    assets: 0,
  })),
}));
vi.mock('../../src/cli/void-home.ts', () => import('../helpers/temp-void-home.ts'));
isolateVoidHome();
vi.mock('../../src/cli/deploy-managed-events.ts', async (original) => ({
  ...(await original<typeof import('../../src/cli/deploy-managed-events.ts')>()),
  streamDirectR2Deploy: upload,
}));

function zeroTrust(
  protectedProject: boolean,
  publicRequestState?: string,
): ProjectZeroTrustResponse {
  return {
    available: true,
    platformStatus: 'ready',
    protectNewProjects: true,
    publicRequest: publicRequestState
      ? {
          id: 'req_1',
          state: publicRequestState,
          heldReason: null,
          targetDeploymentId: 'dep_1',
          gateScanId: null,
          blockers: { count: 0, ids: [] },
        }
      : null,
    project: {
      project_id: 'proj_test',
      desired_protected: protectedProject,
      effective_protected: protectedProject,
      state: protectedProject ? 'protected' : 'public',
      last_error: null,
      updated_at: '2026-12-14T00:00:00Z',
    },
  };
}

const getProjectZeroTrust = vi.fn(async (): Promise<ProjectZeroTrustResponse> => zeroTrust(true));
const client = {
  getProjectZeroTrust,
  preflight: vi.fn(async () => ({ needed: [], skipped: 0 })),
  getResources: vi.fn(async () => []),
  provisionDatabase: vi.fn(async () => ({ ok: true })),
} as unknown as PlatformClient;
const project = { projectId: 'proj_test', slug: 'test-app-b' };
let root: string;
let warn: MockInstance<typeof log.warn>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'void-access-warning-'));
  getProjectZeroTrust.mockReset();
  getProjectZeroTrust.mockResolvedValue(zeroTrust(true));
  warn = vi.spyOn(log, 'warn');
});

afterEach(() => {
  warn.mockRestore();
  rmSync(root, { recursive: true, force: true });
});

/** Deploys a built app with Void auth to a mocked platform. */
async function deploy(config: VoidConfig, authTs?: string) {
  upload.mockClear();
  const files: Record<string, string> = {
    'package.json': '{"name":"test-app-b"}',
    'void.json': JSON.stringify(config),
    'routes/me.ts':
      "import { getUser } from 'void/auth';\nexport const GET = () => ({ email: getUser()?.email });",
    'dist/ssr/index.js': 'export default { fetch() { return new Response("ok"); } };',
    'dist/client/index.html': '<h1>App</h1>',
    ...(authTs ? { 'auth.ts': authTs } : {}),
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  await runFullDeploy(root, project, client, config, undefined, true);
  expect(upload).toHaveBeenCalledOnce();
}

/**
 * An `auth.ts` with plugins shaped like Better Auth's: `magicLink` signs people in,
 * `organization` doesn't. The type-only import keeps it free of runtime imports.
 */
function pluginsAuth(...plugins: Array<string>): string {
  return `import type { VoidAuthConfig } from 'void/auth';
export default (({ defaults }) => ({
  ...defaults,
  plugins: [${plugins.join(', ')}],
})) satisfies VoidAuthConfig;
`;
}
const magicLink =
  "{ id: 'magic-link', endpoints: { signInMagicLink: { path: '/sign-in/magic-link' } } }";
const organization =
  "{ id: 'organization', endpoints: { createOrganization: { path: '/organization/create' } } }";
const cloudflareAccess = "{ id: 'cloudflare-access', endpoints: {} }";

function warnings(): Array<string> {
  return warn.mock.calls.map((call) => String(call[0]));
}

describe('void deploy on a protected Void platform project', () => {
  it('warns before the build about the sign-in methods protection turns off', async () => {
    await deploy(
      { auth: { providers: ['email', 'github', 'google'] } },
      pluginsAuth(magicLink, organization),
    );
    expect(getProjectZeroTrust).toHaveBeenCalledWith('proj_test');
    expect(warnings()).toContain(
      [
        'test-app-b is protected by Cloudflare Access, so visitors sign in with their company identity. These sign-in methods are off while it is protected, and their /api/auth endpoints return 404:',
        '  • email and password, github, google   void.config.ts auth.providers',
        '  • magicLink                            auth.ts plugins',
        'They turn on if a platform administrator makes the project public.',
        'https://void.cloud/guide/auth#void-platform',
      ].join('\n'),
    );
  });

  it('says a waiting public request would turn them on', async () => {
    getProjectZeroTrust.mockResolvedValue(zeroTrust(true, 'waiting_approval'));
    await deploy({ auth: { providers: ['github'] } });
    expect(warnings().join('\n')).toContain(
      'A request to make test-app-b public is waiting for a platform administrator. If it is approved, they turn on.',
    );
  });

  it('lists Better Auth sign-in plugins by the call an app writes', async () => {
    // One Tap and Sign-In with Ethereum add no /sign-in/ endpoint; Generic OAuth adds none at all.
    await deploy(
      {},
      pluginsAuth(
        "{ id: 'one-tap', endpoints: { oneTapCallback: { path: '/one-tap/callback' } } }",
        "{ id: 'siwe', endpoints: { verifySiweMessage: { path: '/siwe/verify' } } }",
        "{ id: 'generic-oauth' }",
        organization,
      ),
    );
    expect(warnings().join('\n')).toContain('  • oneTap, siwe, genericOAuth   auth.ts plugins');
  });

  it('lists email and social providers that auth.ts sets itself', async () => {
    await deploy(
      {},
      `import type { VoidAuthConfig } from 'void/auth';
export default (({ defaults }) => ({
  ...defaults,
  emailAndPassword: { enabled: true, requireEmailVerification: true },
  socialProviders: { discord: { clientId: 'id', clientSecret: 'secret' }, slack: { enabled: false, clientId: 'id', clientSecret: 'secret' } },
})) satisfies VoidAuthConfig;
`,
    );
    const warning = warnings().join('\n');
    expect(warning).toContain('  • email and password   auth.ts emailAndPassword');
    expect(warning).toContain('  • discord              auth.ts socialProviders');
    expect(warning).not.toContain('slack');
  });

  it('asks nothing and warns about nothing for an app that sets up no sign-in of its own', async () => {
    // Void's implicit email and password, and an auth.ts that turns email off.
    await deploy({});
    await deploy(
      {},
      `import type { VoidAuthConfig } from 'void/auth';
export default (({ defaults }) => ({ ...defaults, emailAndPassword: { enabled: false } })) satisfies VoidAuthConfig;
`,
    );
    expect(getProjectZeroTrust).not.toHaveBeenCalled();
    expect(warnings().join('\n')).not.toContain('Cloudflare Access');
  });

  it('says nothing for an app that signs in with cloudflareAccess() itself', async () => {
    // The plugin turns the app's other sign-in off on every request, so going public changes nothing.
    await deploy({ auth: { providers: ['email'] } }, pluginsAuth(cloudflareAccess, magicLink));
    expect(getProjectZeroTrust).not.toHaveBeenCalled();
    expect(warnings().join('\n')).not.toContain('Cloudflare Access');
  });

  it('still lists void.config.ts providers when auth.ts fails to load', async () => {
    await deploy(
      { auth: { providers: ['github'] } },
      `import type { VoidAuthConfig } from 'void/auth';
throw new Error('auth.ts is broken');
export default {} satisfies VoidAuthConfig;
`,
    );
    expect(warnings().join('\n')).toContain('  • github   void.config.ts auth.providers');
  });

  it('says nothing for a public project or a platform that cannot tell', async () => {
    getProjectZeroTrust.mockResolvedValueOnce(zeroTrust(false));
    await deploy({ auth: { providers: ['github'] } });
    getProjectZeroTrust.mockRejectedValueOnce(new Error('404 Not Found'));
    await deploy({ auth: { providers: ['github'] } });
    expect(warnings().join('\n')).not.toContain('Cloudflare Access');
  });
});
