import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DeployManifest } from '@void/deploy-core';
import { savePlatformConnection } from '../../src/cli/platform-registry.ts';
import { startFakePlatform, successScenario } from './fake-platform.ts';

export type SentDeployment = {
  /** What `void deploy` printed. */
  output: string;
  manifest: DeployManifest;
  assetManifest: Record<
    string,
    { blake3: string; size: number; fingerprinted?: boolean; revalidated?: true }
  >;
};

/** Runs `void deploy` against a stand-in for the API, and returns what it was sent. */
export async function deployToFakePlatform(
  root: string,
  options: { filesFirst: boolean; skipBuild?: boolean },
): Promise<SentDeployment> {
  const api = await startFakePlatform({
    scenario: { ...successScenario(), workerModuleStore: {}, filesFirst: options.filesFirst },
    timeScale: 0.001,
  });
  try {
    await mkdir(join(root, '.void'), { recursive: true });
    await writeFile(
      join(root, '.void/project.json'),
      JSON.stringify({ projectId: api.projectId, slug: api.projectSlug, platformUrl: api.url }),
    );
    const registry = join(root, '.void/registry');
    savePlatformConnection(
      {
        accountId: null,
        apiUrl: api.url,
        applicationDomain: 'void.test',
        displayName: 'Fake platform',
        installationId: null,
        kind: 'connected',
        proxyUrl: api.url,
      },
      registry,
    );
    const output = await new Promise<string>((resolve, reject) => {
      const cli = join(import.meta.dirname, '../../dist/cli/cli.mjs');
      const child = spawn(
        process.execPath,
        [cli, 'deploy', '--platform', 'void', ...(options.skipBuild ? ['--skip-build'] : [])],
        {
          cwd: root,
          env: {
            ...process.env,
            NODE_ENV: 'production',
            VOID_API_URL: api.url,
            VOID_TOKEN: 'fake-token',
            VOID_PLATFORM_REGISTRY_DIR: registry,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) {
          resolve(output);
        } else {
          reject(new Error(`void deploy exited with ${String(code)}\n${output}`));
        }
      });
    });
    return { ...(api.deployRequests[0] as Omit<SentDeployment, 'output'>), output };
  } finally {
    await api.close();
  }
}
