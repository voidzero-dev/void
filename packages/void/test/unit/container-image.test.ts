import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { buildContainerImage, pushContainerImage } from '../../src/cli/container-image.ts';
import { stubDocker as stubDockerCommands } from '../helpers/docker-stub.ts';

const START_DOCKER = 'Sandbox image preparation failed. Start Docker and retry the deployment.';

// The wait for a real process also runs in the test that replaces `setTimeout`.
const realSetTimeout = setTimeout;

/** What the stand-in does for a command: exit with a code, stop itself with a signal, or hang. */
type Outcome = number | NodeJS.Signals | 'hang';

type DockerStub = {
  root: string;
  dockerfile: string;
  calls: () => Promise<Array<unknown>>;
  /** The process id of a command that hangs, once it runs. */
  hungPid: () => Promise<number | undefined>;
};

const roots: Array<string> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

/** Install a Docker CLI stand-in that records its arguments and ends each command as given. */
async function stubDocker(outcomes: { build: Outcome; info?: Outcome }): Promise<DockerStub> {
  const root = await mkdtemp(join(tmpdir(), 'void-container-image-'));
  roots.push(root);
  const log = join(root, 'docker.log');
  const pidFile = join(root, 'docker.pid');
  const binary = join(root, 'docker-stub');
  await writeFile(log, '');
  await writeFile(pidFile, '');
  await writeFile(
    binary,
    '#!/usr/bin/env node\n' +
      'const { appendFileSync } = require("node:fs");\n' +
      'const args = process.argv.slice(2);\n' +
      `appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");\n` +
      `const outcome = ${JSON.stringify(outcomes)}[args[0]] ?? 0;\n` +
      'if (typeof outcome === "number") process.exit(outcome);\n' +
      `if (outcome === "hang") appendFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n");\n` +
      'else process.kill(process.pid, outcome);\n' +
      '// Stay until a signal ends the process. A failed test leaves it no longer than this.\n' +
      'setTimeout(() => {}, 30000);\n',
  );
  await chmod(binary, 0o755);
  vi.stubEnv('WRANGLER_DOCKER_BIN', binary);
  return {
    root,
    dockerfile: join(root, 'Dockerfile'),
    calls: async () =>
      (await readFile(log, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line): unknown => JSON.parse(line)),
    hungPid: async () => {
      const text = await readFile(pidFile, 'utf8');
      // The line ends once the whole id is written.
      return text.endsWith('\n') ? Number(text) : undefined;
    },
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

/** Wait until the command that hangs runs, and return its process id. */
async function hung(docker: DockerStub): Promise<number> {
  for (let tries = 0; tries < 400; tries += 1) {
    const pid = await docker.hungPid();
    if (pid !== undefined) {
      return pid;
    }
    await new Promise((resolve) => {
      realSetTimeout(resolve, 10);
    });
  }
  throw new Error('The Docker stand-in did not start in time');
}

// The stand-in is an executable script, which Windows does not launch by path.
describe.skipIf(process.platform === 'win32')('buildContainerImage', () => {
  it('builds without checking the Docker daemon and removes the local tag on dispose', async () => {
    const docker = await stubDocker({ build: 0, info: 0 });

    const image = await buildContainerImage(docker.dockerfile);
    expect(await docker.calls()).toEqual([buildArgs(docker.dockerfile, docker.root)]);

    await image.dispose();
    expect(await docker.calls()).toEqual([
      buildArgs(docker.dockerfile, docker.root),
      ['image', 'rm', image.localReference],
    ]);
  });

  it('reports a failed build as a build failure while Docker is running', async () => {
    const docker = await stubDocker({ build: 1, info: 0 });

    await expect(buildContainerImage(docker.dockerfile)).rejects.toThrow(
      `Sandbox image preparation failed: \`docker build\` exited with code 1 for ${docker.dockerfile}. See the Docker output above.`,
    );
    expect(await docker.calls()).toEqual([buildArgs(docker.dockerfile, docker.root), ['info']]);
  });

  it('asks to start Docker when the daemon does not answer', async () => {
    const docker = await stubDocker({ build: 1, info: 1 });

    await expect(buildContainerImage(docker.dockerfile)).rejects.toThrow(START_DOCKER);
    expect(await docker.calls()).toEqual([buildArgs(docker.dockerfile, docker.root), ['info']]);
  });

  it('reports the failed build when `docker info` does not finish in time', async () => {
    const docker = await stubDocker({ build: 1, info: 'hang' });
    // The deadline is a `setTimeout` in container-image.ts. Reach it without the real wait.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const failure = expect(buildContainerImage(docker.dockerfile)).rejects.toThrow(
      `Sandbox image preparation failed: \`docker build\` exited with code 1 for ${docker.dockerfile}. See the Docker output above.`,
    );
    const pid = await hung(docker);
    vi.runOnlyPendingTimers();
    await failure;

    expect(await docker.calls()).toEqual([buildArgs(docker.dockerfile, docker.root), ['info']]);
    // The deadline stopped the command: signal 0 only asks whether the process exists.
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('names the signal that stopped the build, without asking the daemon', async () => {
    const docker = await stubDocker({ build: 'SIGTERM' });

    await expect(buildContainerImage(docker.dockerfile)).rejects.toThrow(
      `Sandbox image preparation failed: \`docker build\` was stopped by SIGTERM for ${docker.dockerfile}.`,
    );
    expect(await docker.calls()).toEqual([buildArgs(docker.dockerfile, docker.root)]);
  });

  it('names the cause when the Docker CLI is missing', async () => {
    const docker = await stubDocker({ build: 0 });
    const missing = join(docker.root, 'missing-docker');
    vi.stubEnv('WRANGLER_DOCKER_BIN', missing);

    await expect(buildContainerImage(docker.dockerfile)).rejects.toThrow(
      `Sandbox image preparation failed: the Docker CLI could not be started (spawn ${missing} ENOENT). Check that Docker is installed and retry the deployment.`,
    );
    expect(await docker.calls()).toEqual([]);
  });
});

const PUSH = {
  registry: 'registry.cloudflare.com',
  repository: 'account-id/void-sandbox',
  tag: 'fixture',
  username: 'v1',
  password: 'registry-password',
};
const TAGGED = 'registry.cloudflare.com/account-id/void-sandbox:fixture';

describe.skipIf(process.platform === 'win32')('pushContainerImage', () => {
  it('reads the digest from the registry manifest when Docker records no RepoDigests', async () => {
    const digest = `sha256:${'f'.repeat(64)}`;
    const docker = await stubDockerCommands({
      'image inspect': '[]',
      'manifest inspect': JSON.stringify({ Descriptor: { digest } }),
    });

    await expect(pushContainerImage('void-sandbox:fixture', PUSH)).resolves.toBe(
      `registry.cloudflare.com/account-id/void-sandbox@${digest}`,
    );
    expect((await docker.calls()).map(({ args }) => args.slice(0, 2))).toEqual([
      ['login', '--password-stdin'],
      ['tag', 'void-sandbox:fixture'],
      ['push', TAGGED],
      ['image', 'inspect'],
      ['manifest', 'inspect'],
    ]);
  });

  it('kills a running docker push when the operation is cancelled', async () => {
    const docker = await stubDockerCommands({ push: 'hang' });
    const controller = new AbortController();

    const pushed = pushContainerImage('void-sandbox:fixture', PUSH, controller.signal);
    let pid: number | undefined;
    for (let tries = 0; pid === undefined && tries < 400; tries += 1) {
      pid = await docker.hungPid();
      await new Promise((resolve) => {
        realSetTimeout(resolve, 10);
      });
    }
    expect(pid).toBeTypeOf('number');
    controller.abort(new Error('The Cloudflare operation timed out.'));

    await expect(pushed).rejects.toThrow('The Cloudflare operation timed out.');
    // Signal 0 only asks whether the process exists.
    expect(() => process.kill(pid ?? 0, 0)).toThrow();
    // Nothing runs after the cancelled push.
    expect((await docker.calls()).map(({ args }) => args[0])).toEqual(['login', 'tag', 'push']);
  });
});
