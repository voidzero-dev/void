import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import { syncWranglerDurableObjects } from '../../src/cli/wrangler.ts';
import type { VoidConfig } from '../../src/config.ts';

vi.mock('../../src/cli/wrangler.ts', { spy: true });

const roots: Array<string> = [];

function classify(root: string, config: VoidConfig, options: CloudflareDeployAppOptions = {}) {
  return classifyCloudflareDeployApp(
    root,
    config,
    options,
    analyzeApplicationSync(root, { config, environment: 'prod' }),
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('classifyCloudflareDeployApp', () => {
  it('selects a Worker for an app whose only backend is a Workflow', () => {
    const root = mkdtempSync(join(tmpdir(), 'void-cloudflare-classify-'));
    roots.push(root);
    writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { vite: '*' } }));
    mkdirSync(join(root, 'workflows'));
    writeFileSync(
      join(root, 'workflows', 'onboarding.ts'),
      "import { defineWorkflow } from 'void/workflows'; export default defineWorkflow({ async run() {} });",
    );

    expect(resolveCloudflareStaticPreset(root, {}, {})).toBeNull();
    expect(classify(root, {})).toEqual({ supported: true });
    expect(classify(root, { inference: { appType: 'void' } })).toEqual({ supported: true });

    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { '@sveltejs/kit': '*' } }),
    );
    expect(classify(root, {})).toEqual({
      supported: false,
      reason: expect.stringContaining('framework adapter mode'),
    });
  });

  it('keeps the full Worker when Pages are prerendered and a Workflow is declared', async () => {
    const root = mkdtempSync(join(tmpdir(), 'void-cloudflare-classify-'));
    roots.push(root);
    mkdirSync(join(root, 'pages'));
    writeFileSync(
      join(root, 'pages', 'index.tsx'),
      'export default function Page() { return null; }',
    );
    const config = { output: 'static' } satisfies VoidConfig;
    expect(await resolveCloudflareVoidStaticPreset(root, config)).toMatchObject({
      appType: 'static',
    });

    mkdirSync(join(root, 'workflows'));
    writeFileSync(
      join(root, 'workflows', 'onboarding.ts'),
      "import { defineWorkflow } from 'void/workflows'; export default defineWorkflow({ async run() {} });",
    );
    expect(await resolveCloudflareVoidStaticPreset(root, config)).toBeNull();
  });

  it('accepts a SvelteKit project whose routes live under src/routes', () => {
    const root = mkdtempSync(join(tmpdir(), 'void-cloudflare-classify-'));
    roots.push(root);
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ devDependencies: { '@sveltejs/kit': '2.70.3', vite: '8.0.0' } }),
    );
    mkdirSync(join(root, 'src/routes'), { recursive: true });

    expect(classify(root, {})).toEqual({ supported: true });
  });

  it('describes an unresolved static output without claiming static deploys are unsupported', () => {
    const root = mkdtempSync(join(tmpdir(), 'void-cloudflare-classify-'));
    roots.push(root);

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

  it('preserves a file collision error from the Worker settings sync', () => {
    const root = mkdtempSync(join(tmpdir(), 'void-cloudflare-classify-'));
    roots.push(root);
    mkdirSync(join(root, 'routes'));
    writeFileSync(join(root, 'routes/index.ts'), "export const GET = () => new Response('ok');");
    vi.mocked(syncWranglerDurableObjects).mockImplementationOnce(() => {
      throw Object.assign(new Error('EEXIST: could not write Worker settings'), { code: 'EEXIST' });
    });

    expect(classify(root, {}, { seedConfig: true })).toEqual({
      supported: false,
      reason: 'deploy: EEXIST: could not write Worker settings',
    });
  });
});
