import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { analyzeApplicationSync } from '../../src/application-analysis.ts';
import { classifyCloudflareDeployApp } from '../../src/cli/cloudflare-deploy/classify.ts';
import type { CloudflareDeployAppOptions } from '../../src/cli/cloudflare-deploy/classify.ts';
import {
  resolveCloudflareStaticPreset,
  resolveCloudflareVoidStaticPreset,
} from '../../src/cli/deploy-cloudflare-static.ts';
import { usesWorkerEntry } from '../../src/cli/preset.ts';
import { syncWranglerDurableObjects } from '../../src/cli/wrangler.ts';
import type { VoidConfig } from '../../src/config.ts';

vi.mock('../../src/cli/wrangler.ts', { spy: true });

const roots: Array<string> = [];

async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-cloudflare-classify-'));
  roots.push(root);
  return root;
}
async function addWorkflow(root: string): Promise<void> {
  await mkdir(join(root, 'workflows'));
  await writeFile(
    join(root, 'workflows/onboarding.ts'),
    "import { defineWorkflow } from 'void/workflows'; export default defineWorkflow({ async run() {} });",
  );
}

function classify(root: string, config: VoidConfig, options: CloudflareDeployAppOptions = {}) {
  return classifyCloudflareDeployApp(
    root,
    config,
    options,
    analyzeApplicationSync(root, { config, environment: 'prod' }),
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

describe('classifyCloudflareDeployApp', () => {
  it('keeps generated auth when an app has a Cloudflare main and no routes', async () => {
    const root = await project();
    const config = { cloudflare: { main: 'worker.ts' }, auth: {} };
    expect(usesWorkerEntry(analyzeApplicationSync(root, { config }))).toBe(false);
  });

  it.each([{ alwaysUseHttps: true }, { redirects: { '/old': '/' } }])(
    'rejects Void routing settings owned by an existing Worker (%o)',
    async (routing) => {
      expect(
        classify(await project(), { cloudflare: { main: 'worker.ts' }, routing }),
      ).toMatchObject({
        supported: false,
        reason: expect.stringContaining('routing'),
      });
    },
  );

  it('selects a Worker for an app whose only backend is a Workflow', async () => {
    const root = await project();
    await writeFile(join(root, 'package.json'), JSON.stringify({ devDependencies: { vite: '*' } }));
    await addWorkflow(root);

    expect(resolveCloudflareStaticPreset(root, {}, {})).toBeNull();
    expect(classify(root, {})).toEqual({ supported: true });
    expect(classify(root, { inference: { appType: 'void' } })).toEqual({ supported: true });

    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { '@sveltejs/kit': '*' } }),
    );
    expect(classify(root, {})).toEqual({
      supported: false,
      reason: expect.stringContaining('framework adapter mode'),
    });
  });

  it.each(['Workflow', 'named export'])(
    'keeps the full Worker when Pages are prerendered with a %s',
    async (feature) => {
      const root = await project();
      await mkdir(join(root, 'pages'));
      await writeFile(
        join(root, 'pages', 'index.tsx'),
        'export default function Page() { return null; }',
      );
      const config = { output: 'static' } satisfies VoidConfig;
      expect(await resolveCloudflareVoidStaticPreset(root, config)).toMatchObject({
        appType: 'static',
      });

      if (feature === 'Workflow') {
        await addWorkflow(root);
      } else {
        await writeFile(join(root, 'worker.exports.js'), 'export class Greeting {}');
      }
      expect(await resolveCloudflareVoidStaticPreset(root, config)).toBeNull();
    },
  );

  it('accepts a SvelteKit project whose routes live under src/routes', async () => {
    const root = await project();
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ devDependencies: { '@sveltejs/kit': '2.70.3', vite: '8.0.0' } }),
    );
    await mkdir(join(root, 'src/routes'), { recursive: true });

    expect(classify(root, {})).toEqual({ supported: true });
  });

  it('describes an unresolved static output without claiming static deploys are unsupported', async () => {
    const root = await project();

    const result = classify(root, { inference: { appType: 'static' } });

    expect(result).toEqual({
      supported: false,
      reason: [
        'deploy: --platform cloudflare could not resolve the static output to deploy.',
        'Set inference.outputDir in void.config.ts, pass --dir with an existing build directory,',
        'or add a supported build tool so Void can locate the generated static assets.',
      ].join('\n'),
    });
  });

  it('rejects an unparseable wrangler.jsonc without overwriting it', async () => {
    const root = await project();
    await mkdir(join(root, 'routes'));
    await writeFile(join(root, 'routes/index.ts'), "export const GET = () => new Response('ok');");
    await mkdir(join(root, 'durable-objects'));
    await writeFile(join(root, 'durable-objects/counter.ts'), 'export default class Counter {}');
    const malformed = '{\n  // app\n  "name": "my-app"\n  "vars": { "A": "1" }\n}\n';
    await writeFile(join(root, 'wrangler.jsonc'), malformed);

    const result = classify(root, {});
    expect(result.supported).toBe(false);
    expect(result.supported === false && result.reason).toMatch(/wrangler\.jsonc/);
    expect(await readFile(join(root, 'wrangler.jsonc'), 'utf8')).toBe(malformed);
  });

  it('preserves a file collision error from the Worker settings sync', async () => {
    const root = await project();
    await mkdir(join(root, 'routes'));
    await writeFile(join(root, 'routes/index.ts'), "export const GET = () => new Response('ok');");
    vi.mocked(syncWranglerDurableObjects).mockImplementationOnce(() => {
      throw Object.assign(new Error('EEXIST: could not write Worker settings'), { code: 'EEXIST' });
    });

    expect(classify(root, {}, { seedConfig: true })).toEqual({
      supported: false,
      reason: 'deploy: EEXIST: could not write Worker settings',
    });
  });
});
