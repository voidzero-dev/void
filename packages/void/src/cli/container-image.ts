import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname } from 'pathslash';

/** A daemon that does not answer must not keep back the report of a failed build. */
const DAEMON_TIMEOUT_MS = 5000;

/** The exit code, the signal that stopped the command, or the error that kept it from starting. */
type DockerResult = number | NodeJS.Signals | Error;

/**
 * Run a Docker command. With `timeoutMs`, a CLI that is still running by then is killed. That is
 * enough for `docker info`, the one command with a deadline: it starts plugins only to read their
 * metadata, before it asks the daemon, so it has no child process while it waits.
 */
function docker(
  args: Array<string>,
  options: { quiet?: boolean; timeoutMs?: number } = {},
): Promise<DockerResult> {
  return new Promise((resolve) => {
    const child = spawn(process.env.WRANGLER_DOCKER_BIN ?? 'docker', args, {
      stdio: options.quiet ? 'ignore' : 'inherit',
    });
    const deadline =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            child.kill('SIGKILL');
          }, options.timeoutMs);
    const settle = (result: DockerResult) => {
      clearTimeout(deadline);
      resolve(result);
    };
    child.once('error', settle);
    child.once('exit', (code, signal) => {
      // Node reports exactly one of the two.
      settle(code ?? signal ?? 1);
    });
  });
}

/**
 * Whether the Docker daemon answers `docker info`, the check the Cloudflare plugin makes before it
 * builds container images. A CLI that is missing, fails, or doesn't answer in time counts as no.
 */
export async function isDockerReachable(): Promise<boolean> {
  return (await docker(['info'], { quiet: true, timeoutMs: DAEMON_TIMEOUT_MS })) === 0;
}

/** Say why `docker build` produced no image. */
async function describeBuildFailure(build: DockerResult, dockerfile: string): Promise<string> {
  if (build instanceof Error) {
    return `Sandbox image preparation failed: the Docker CLI could not be started (${build.message}). Check that Docker is installed and retry the deployment.`;
  }
  if (typeof build === 'string') {
    return `Sandbox image preparation failed: \`docker build\` was stopped by ${build} for ${dockerfile}.`;
  }
  // Docker has printed why the build failed. Starting Docker helps only when its daemon is known
  // not to answer: a probe that times out or cannot run leaves the build failure as the report.
  const daemon = await docker(['info'], { quiet: true, timeoutMs: DAEMON_TIMEOUT_MS });
  if (typeof daemon === 'number' && daemon !== 0) {
    return 'Sandbox image preparation failed. Start Docker and retry the deployment.';
  }
  return `Sandbox image preparation failed: \`docker build\` exited with code ${build} for ${dockerfile}. See the Docker output above.`;
}

/** Build locally; the pinned cf uploader pushes this tag to the managed registry. */
export async function buildContainerImage(
  dockerfile: string,
  buildContext: string = dirname(dockerfile),
): Promise<{ localReference: string; dispose(): Promise<void> }> {
  const localReference = `void-sandbox-build:${randomUUID()}`;
  const build = await docker([
    'build',
    '--platform',
    'linux/amd64',
    '--file',
    dockerfile,
    '--tag',
    localReference,
    buildContext,
  ]);
  if (build !== 0) {
    throw new Error(await describeBuildFailure(build, dockerfile));
  }
  return {
    localReference,
    dispose: async () => {
      await docker(['image', 'rm', localReference], { quiet: true });
    },
  };
}
