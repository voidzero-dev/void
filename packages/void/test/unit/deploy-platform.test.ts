import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { resolveDeploymentPlatform, runDeploy } from '../../src/cli/deploy.ts';
import { isolateVoidHome } from '../helpers/temp-void-home.ts';

vi.mock('../../src/cli/void-home.ts', () => import('../helpers/temp-void-home.ts'));
isolateVoidHome();

const roots: Array<string> = [];

async function makeRoot(config?: Record<string, unknown>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-deploy-platform-'));
  roots.push(root);
  if (config) {
    await mkdir(join(root, '.void'), { recursive: true });
    await writeFile(join(root, '.void', 'project.json'), JSON.stringify(config, null, 2) + '\n');
  }
  return root;
}

describe('resolveDeploymentPlatform', () => {
  afterEach(async () => {
    while (roots.length > 0) {
      await rm(roots.pop()!, { recursive: true, force: true });
    }
  });

  it('lets an explicit platform override the saved preference', async () => {
    const root = await makeRoot({ platform: 'cloudflare' });
    expect(resolveDeploymentPlatform(root, { platform: 'void' })).toBe('void');
  });

  it('retains Void as the fallback for projects initialized by older SDKs', async () => {
    expect(resolveDeploymentPlatform(await makeRoot())).toBe('void');
  });

  it('stops with guidance when deployment setup was skipped', async () => {
    const root = await makeRoot({ platform: 'none' });
    await expect(runDeploy(root)).rejects.toThrow(
      'Pass `--platform cloudflare` or `--platform void` to choose a destination.',
    );
  });
});
