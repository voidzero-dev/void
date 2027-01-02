import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { withPlatformDiscovery } from '../helpers/platform-discovery.ts';
import { isolateVoidHome } from '../helpers/temp-void-home.ts';

vi.mock('../../src/cli/void-home.ts', () => import('../helpers/temp-void-home.ts'));
isolateVoidHome();

const { runDeploy } = await import('../../src/cli/deploy.ts');
const { runRollbackCommand } = await import('../../src/cli/rollback.ts');
const { savePlatformConnection } = await import('../../src/cli/platform-registry.ts');

const NAMES = '*.previews.example.app';
const CERTIFICATE_WARNING =
  "Cloudflare didn't let this Void platform check certificates. The project's subdomains only work if a certificate covers *.previews.example.app.";
let root: string;
let output: string;
let requests: Array<string>;
let deployed: { manifest: Record<string, unknown> } | undefined;

type FakePlatform = {
  capabilities?: Record<string, unknown>;
  refusal?: { status: number; body: object };
  certificateWarning?: string;
  admissionWarning?: string;
  projectExists?: boolean;
};

/** A platform at `api.test`; it records what the deploy asks for and answers like a real one. */
function servePlatform({
  capabilities = { subdomains: true },
  refusal,
  certificateWarning,
  admissionWarning = certificateWarning,
  projectExists = true,
}: FakePlatform = {}): void {
  const project = { id: 'proj_1', slug: 'previews', role: 'owner', status: 'active' };
  vi.stubGlobal(
    'fetch',
    withPlatformDiscovery(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const request = `${init?.method ?? 'GET'} ${url.pathname}`;
      requests.push(request);
      switch (request) {
        case 'GET /capabilities':
          return Response.json(capabilities);
        case 'GET /projects/resolve':
          return Response.json({ project: projectExists ? project : null });
        case 'GET /projects/proj_1':
          return Response.json(project);
        case 'POST /projects':
          return Response.json(project);
        case 'GET /projects/proj_1/deploy/subdomains':
          return refusal
            ? Response.json(refusal.body, { status: refusal.status })
            : Response.json({ hostname: NAMES, certificateWarning });
        case 'GET /projects/proj_1/deployments':
          return Response.json({
            activeDeploymentId: 'dpl_2',
            deployments: ['dpl_1', 'dpl_2'].map((id) => ({ id, status: 'live', retained: true })),
          });
        case 'POST /projects/proj_1/rollback':
          return Response.json({ ok: true, deploymentId: 'dpl_1', certificateWarning });
        case 'POST /projects/proj_1/deploy/preflight':
          return Response.json({ needed: [], total: 1, skipped: 1 });
        case 'POST /projects/proj_1/deploy':
          deployed = JSON.parse(String(init?.body)) as typeof deployed;
          return new Response(
            `${JSON.stringify({ event: 'done', deployment: 'dpl_1', url: 'https://previews.example.app', urls: ['https://previews.example.app'], assets: 1, workers: 0, certificateWarning: admissionWarning })}\n`,
            {
              headers: {
                'Content-Type': 'application/x-ndjson',
                'X-Void-Deployment-Id': 'dpl_1',
              },
            },
          );
        default:
          return Response.json({ error: 'not_found', message: 'Not found.' }, { status: 404 });
      }
    }),
  );
}

async function writeProject(routing: object | undefined): Promise<void> {
  const files = {
    'package.json': JSON.stringify({ name: 'previews' }),
    'void.config.ts': `export default ${JSON.stringify({
      inference: { appType: 'static', outputDir: 'site', build: 'node build.mjs' },
      ...(routing ? { routing } : {}),
    })};`,
    'build.mjs': `import { writeFileSync } from 'node:fs'; writeFileSync('built', '');`,
    'site/index.html': '<h1>home</h1>',
  };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

/** What the terminal shows, with wrapped lines joined and the frame left out. */
const terminalText = () =>
  stripVTControlCharacters(output)
    .replaceAll(/[│┌└├]/g, ' ')
    .replaceAll(/\s+/g, ' ');
const deploy = () => runDeploy(root, { platform: 'void', projectSlug: 'previews' });
const built = () =>
  readFile(join(root, 'built')).then(
    () => true,
    () => false,
  );

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'void-subdomains-'));
  output = '';
  requests = [];
  deployed = undefined;
  savePlatformConnection({
    accountId: null,
    apiUrl: 'https://api.test',
    applicationDomain: 'example.app',
    displayName: 'Test platform',
    installationId: null,
    kind: 'connected',
    proxyUrl: 'https://proxy.test',
  });
  vi.stubEnv('VOID_TOKEN', 'token');
  vi.stubEnv('VOID_API_URL', 'https://api.test');
  vi.stubEnv('GITHUB_ACTIONS', '');
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

describe('void deploy with routing.subdomains', () => {
  it('sends the setting and shows the names it answers', async () => {
    servePlatform();
    await writeProject({ subdomains: true });

    await deploy();

    expect(deployed?.manifest.subdomains).toBe(true);
    expect(stripVTControlCharacters(output)).toMatch(/Subdomains\s+\*\.previews\.example\.app/);
    expect(output).not.toContain('certificate');
  });

  it('shows a warning that first arrived at admission after the build', async () => {
    servePlatform({ admissionWarning: CERTIFICATE_WARNING });
    await writeProject({ subdomains: true });

    await deploy();

    const lines = terminalText();
    expect(lines.split(CERTIFICATE_WARNING)).toHaveLength(2);
    expect(lines).toMatch(/Subdomains \*\.previews\.example\.app · certificate not checked/);
  });

  it("warns before the build when the platform couldn't check the certificate", async () => {
    servePlatform({ certificateWarning: CERTIFICATE_WARNING });
    await writeProject({ subdomains: true });

    await deploy();

    expect(deployed?.manifest.subdomains).toBe(true);
    const lines = terminalText();
    expect(lines.split(CERTIFICATE_WARNING)).toHaveLength(2);
    expect(lines.indexOf(CERTIFICATE_WARNING)).toBeLessThan(lines.indexOf('node build.mjs'));
    expect(lines).toMatch(/Subdomains \*\.previews\.example\.app · certificate not checked/);
  });

  it.each([undefined, { subdomains: false }])(
    'asks for nothing and sends nothing without it: %j',
    async (routing) => {
      servePlatform({ capabilities: {} });
      await writeProject(routing);

      await deploy();

      expect(deployed?.manifest).not.toHaveProperty('subdomains');
      expect(requests).not.toContain('GET /capabilities');
      expect(requests).not.toContain('GET /projects/proj_1/deploy/subdomains');
      expect(output).not.toContain('Subdomains');
    },
  );

  it('stops before the build on a platform that predates it', async () => {
    servePlatform({ capabilities: { rateLimits: true } });
    await writeProject({ subdomains: true });

    await expect(deploy()).rejects.toThrow(
      'deploy: This Void platform does not support `routing.subdomains` from void.config.ts. Ask its administrator to upgrade with `void platform upgrade`.',
    );

    expect(await built()).toBe(false);
    expect(deployed).toBeUndefined();
  });

  it('creates no project on a platform that predates it', async () => {
    servePlatform({ capabilities: {}, projectExists: false });
    await writeProject({ subdomains: true });

    await expect(deploy()).rejects.toThrow('does not support `routing.subdomains`');

    expect(requests).not.toContain('POST /projects');
  });

  it.each([true, false])(
    'reports what changed before certificate refusal (project exists: %s)',
    async (projectExists) => {
      const message =
        'No certificate covers *.previews.example.app. A platform administrator can order one: https://void.cloud/guide/platform/installation/domains#project-subdomains.';
      servePlatform({
        projectExists,
        refusal: { status: 409, body: { error: 'certificate_missing', message } },
      });
      await writeProject({ subdomains: true });

      const error = await deploy().catch((thrown: unknown) => thrown as Error);

      expect((error as Error).message.split('\n')[0]).toBe(message);
      if (!projectExists) {
        expect(requests).toContain('POST /projects');
        expect(JSON.parse(await readFile(join(root, '.void/project.json'), 'utf8'))).toMatchObject({
          projectId: 'proj_1',
          slug: 'previews',
        });
        expect(stripVTControlCharacters(output)).toContain('Created and linked to previews');
      } else {
        expect(requests).not.toContain('POST /projects');
        expect(output).not.toContain('Created and linked');
      }
      expect(await built()).toBe(false);
      expect(deployed).toBeUndefined();
    },
  );
});

describe('void project rollback to a deployment with routing.subdomains', () => {
  it.each([CERTIFICATE_WARNING, undefined])(
    'shows what the platform says about the certificate: %s',
    async (certificateWarning) => {
      servePlatform({ certificateWarning });
      await mkdir(join(root, '.void'));
      await writeFile(
        join(root, '.void/project.json'),
        JSON.stringify({ projectId: 'proj_1', slug: 'previews', platformUrl: 'https://api.test' }),
      );

      await runRollbackCommand(root, 'dpl_1');

      expect(terminalText()).toContain('Rolled back to dpl_1.');
      expect(terminalText().includes(CERTIFICATE_WARNING)).toBe(certificateWarning !== undefined);
    },
  );
});
