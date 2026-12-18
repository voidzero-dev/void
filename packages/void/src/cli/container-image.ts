import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname } from 'pathslash';

/** A daemon that does not answer must not keep back the report of a failed build. */
const DAEMON_TIMEOUT_MS = 5000;

/** The exit code, the signal that stopped the command, or the error that kept it from starting. */
type DockerResult = number | NodeJS.Signals | Error;

type DockerRun = Readonly<{ result: DockerResult; stdout: string; stderr: string }>;

type DockerOptions = Readonly<{
  /** `inherit` shows Docker's output; `capture` keeps it for the caller and for errors. */
  output?: 'inherit' | 'ignore' | 'capture';
  /** Kill a CLI that is still running by then. */
  timeoutMs?: number;
  /** Kill the CLI when this aborts, such as at the operation's deadline. */
  signal?: AbortSignal;
  /** Written to the CLI's stdin, which is otherwise closed. */
  input?: string;
}>;

/**
 * Run a Docker command. A timeout is enough for `docker info`: it starts plugins only to read
 * their metadata, before it asks the daemon, so it has no child process while it waits.
 */
function docker(args: Array<string>, options: DockerOptions = {}): Promise<DockerRun> {
  const output = options.output ?? 'inherit';
  return new Promise((resolve) => {
    const child = spawn(process.env.WRANGLER_DOCKER_BIN ?? 'docker', args, {
      stdio: [
        options.input === undefined ? 'ignore' : 'pipe',
        output === 'capture' ? 'pipe' : output,
        output === 'capture' ? 'pipe' : output,
      ],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    let killed = false;
    const kill = () => {
      killed = true;
      child.kill('SIGKILL');
    };
    const deadline =
      options.timeoutMs === undefined ? undefined : setTimeout(kill, options.timeoutMs);
    options.signal?.addEventListener('abort', kill, { once: true });
    if (options.signal?.aborted) {
      kill();
    }
    let settled = false;
    const settle = (result: DockerResult) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(deadline);
      options.signal?.removeEventListener('abort', kill);
      resolve({ result, stdout, stderr });
    };
    child.once('error', settle);
    // `close` waits for the output streams, so captured output is complete. A killed CLI may
    // leave a helper holding them open, so it settles at its own exit.
    child.once('close', (code, signal) => {
      // Node reports exactly one of the two.
      settle(code ?? signal ?? 1);
    });
    child.once('exit', (code, signal) => {
      if (killed) {
        settle(signal ?? code ?? 1);
      }
    });
    if (options.input !== undefined) {
      child.stdin?.end(options.input);
    }
  });
}

/**
 * Whether the Docker daemon answers `docker info`, the check the Cloudflare plugin makes before it
 * builds container images. A CLI that is missing, fails, or doesn't answer in time counts as no.
 */
export async function isDockerReachable(): Promise<boolean> {
  const { result } = await docker(['info'], { output: 'ignore', timeoutMs: DAEMON_TIMEOUT_MS });
  return result === 0;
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
  const daemon = await docker(['info'], { output: 'ignore', timeoutMs: DAEMON_TIMEOUT_MS });
  if (typeof daemon.result === 'number' && daemon.result !== 0) {
    return 'Sandbox image preparation failed. Start Docker and retry the deployment.';
  }
  return `Sandbox image preparation failed: \`docker build\` exited with code ${build} for ${dockerfile}. See the Docker output above.`;
}

/** Build locally; the upload pushes this tag to the account registry with `docker push`. */
export async function buildContainerImage(
  dockerfile: string,
  buildContext: string = dirname(dockerfile),
): Promise<{ localReference: string; dispose(): Promise<void> }> {
  const localReference = `void-sandbox-build:${randomUUID()}`;
  const { result } = await docker([
    'build',
    '--platform',
    'linux/amd64',
    '--file',
    dockerfile,
    '--tag',
    localReference,
    buildContext,
  ]);
  if (result !== 0) {
    throw new Error(await describeBuildFailure(result, dockerfile));
  }
  return {
    localReference,
    dispose: async () => {
      await docker(['image', 'rm', localReference], { output: 'ignore' });
    },
  };
}

/** Where a local image goes: a registry repository and tag, with the registry's credentials. */
export type ContainerImagePush = Readonly<{
  /** The registry host, such as `registry.cloudflare.com`. */
  registry: string;
  /** The repository on the registry, such as `<account>/<name>`. */
  repository: string;
  tag: string;
  /** Short-lived credentials, written to `docker login` on stdin, never as an argument. */
  username: string;
  password: string;
}>;

/** Run one step of the push; a failure names the command and Docker's own message. */
async function dockerStep(
  args: Array<string>,
  signal: AbortSignal | undefined,
  input?: string,
): Promise<string> {
  const run = await docker(args, {
    output: 'capture',
    ...(signal ? { signal } : {}),
    ...(input === undefined ? {} : { input }),
  });
  signal?.throwIfAborted();
  if (run.result === 0) {
    return run.stdout;
  }
  const command = `docker ${args[0]}${args[0] === 'image' || args[0] === 'manifest' ? ` ${args[1]}` : ''}`;
  const reason =
    run.result instanceof Error
      ? `could not start the Docker CLI (${run.result.message})`
      : typeof run.result === 'string'
        ? `was stopped by ${run.result}`
        : `exited with code ${run.result}`;
  const diagnostic = run.stderr.trim();
  throw new Error(
    `Container image push failed: \`${command}\` ${reason}.${diagnostic ? ` ${diagnostic}` : ''}`,
  );
}

/**
 * Push a local image the way `wrangler containers push` does: `docker login --password-stdin`,
 * `docker tag`, `docker push`, then the pushed digest from the image's `RepoDigests`, or from the
 * registry's manifest when Docker doesn't record one. Returns the image by digest. Aborting
 * `signal` kills the running Docker command.
 */
export async function pushContainerImage(
  localReference: string,
  target: ContainerImagePush,
  signal?: AbortSignal,
): Promise<string> {
  const repository = `${target.registry}/${target.repository}`;
  const tagged = `${repository}:${target.tag}`;
  await dockerStep(
    ['login', '--password-stdin', '--username', target.username, target.registry],
    signal,
    target.password,
  );
  await dockerStep(['tag', localReference, tagged], signal);
  await dockerStep(['push', tagged], signal);
  const inspected = await dockerStep(
    ['image', 'inspect', tagged, '--format', '{{ json .RepoDigests }}'],
    signal,
  );
  const digests: unknown = JSON.parse(inspected.trim() || '[]');
  const pushed = Array.isArray(digests)
    ? digests.find(
        (entry): entry is string => typeof entry === 'string' && entry.startsWith(`${repository}@`),
      )
    : undefined;
  if (pushed) {
    return pushed;
  }
  const manifest: unknown = JSON.parse(
    await dockerStep(['manifest', 'inspect', '-v', tagged], signal),
  );
  const digest =
    typeof manifest === 'object' &&
    manifest !== null &&
    'Descriptor' in manifest &&
    typeof manifest.Descriptor === 'object' &&
    manifest.Descriptor !== null &&
    'digest' in manifest.Descriptor &&
    typeof manifest.Descriptor.digest === 'string'
      ? manifest.Descriptor.digest
      : undefined;
  if (!digest || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new Error(`Container image push failed: Docker reported no digest for ${tagged}.`);
  }
  return `${repository}@${digest}`;
}
