import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { buildContainerImage } from '../../src/cli/container-image.ts';

const START_DOCKER = 'Sandbox image preparation failed. Start Docker and retry the deployment.';

const roots: Array<string> = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Install a Docker CLI stand-in that records its arguments and exits `build` and `info` as given. */
function stubDocker(exits: { build: number; info: number }): {
  root: string;
  dockerfile: string;
  calls: () => Array<unknown>;
} {
  const root = mkdtempSync(join(tmpdir(), 'void-container-image-'));
  roots.push(root);
  const log = join(root, 'docker.log');
  const binary = join(root, 'docker-stub');
  writeFileSync(log, '');
  writeFileSync(
    binary,
    '#!/usr/bin/env node\n' +
      'const args = process.argv.slice(2);\n' +
      `require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");\n` +
      `process.exit(${JSON.stringify(exits)}[args[0]] ?? 0);\n`,
  );
  chmodSync(binary, 0o755);
  vi.stubEnv('WRANGLER_DOCKER_BIN', binary);
  return {
    root,
    dockerfile: join(root, 'Dockerfile'),
    calls: () =>
      readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line): unknown => JSON.parse(line)),
  };
}

function buildArgs(dockerfile: string, context: string): Array<unknown> {
  return [
    'build',
    '--platform',
    'linux/amd64',
    '--file',
    dockerfile,
    '--tag',
    expect.stringMatching(/^void-sandbox-build:/),
    context,
  ];
}

// The stand-in is an executable script, which Windows does not launch by path.
describe.skipIf(process.platform === 'win32')('buildContainerImage', () => {
  it('builds without checking the Docker daemon and removes the local tag on dispose', async () => {
    const docker = stubDocker({ build: 0, info: 0 });

    const image = await buildContainerImage(docker.dockerfile);
    expect(docker.calls()).toEqual([buildArgs(docker.dockerfile, docker.root)]);

    await image.dispose();
    expect(docker.calls()).toEqual([
      buildArgs(docker.dockerfile, docker.root),
      ['image', 'rm', image.localReference],
    ]);
  });

  it('reports a failed build as a build failure while Docker is running', async () => {
    const docker = stubDocker({ build: 1, info: 0 });

    await expect(buildContainerImage(docker.dockerfile)).rejects.toThrow(
      `Sandbox image preparation failed: \`docker build\` exited with code 1 for ${docker.dockerfile}. See the Docker output above.`,
    );
    expect(docker.calls()).toEqual([buildArgs(docker.dockerfile, docker.root), ['info']]);
  });

  it('asks to start Docker when the daemon does not answer', async () => {
    const docker = stubDocker({ build: 1, info: 1 });

    await expect(buildContainerImage(docker.dockerfile)).rejects.toThrow(START_DOCKER);
    expect(docker.calls()).toEqual([buildArgs(docker.dockerfile, docker.root), ['info']]);
  });

  it('asks to start Docker when its CLI cannot be launched', async () => {
    const docker = stubDocker({ build: 0, info: 0 });
    vi.stubEnv('WRANGLER_DOCKER_BIN', join(docker.root, 'missing-docker'));

    await expect(buildContainerImage(docker.dockerfile)).rejects.toThrow(START_DOCKER);
    expect(docker.calls()).toEqual([]);
  });
});
