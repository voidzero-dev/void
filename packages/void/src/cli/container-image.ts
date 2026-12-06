import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { dirname } from 'pathslash';

/** Resolves the exit code; `null` when the Docker CLI cannot start or a signal ends it. */
function docker(args: Array<string>, quiet = false): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(process.env.WRANGLER_DOCKER_BIN ?? 'docker', args, {
      stdio: quiet ? 'ignore' : 'inherit',
    });
    child.once('error', () => resolve(null));
    child.once('exit', resolve);
  });
}

/** Build locally; the pinned cf uploader pushes this tag to the managed registry. */
export async function buildContainerImage(
  dockerfile: string,
  buildContext: string = dirname(dockerfile),
): Promise<{ localReference: string; dispose(): Promise<void> }> {
  const localReference = `void-sandbox-build:${randomUUID()}`;
  const code = await docker([
    'build',
    '--platform',
    'linux/amd64',
    '--file',
    dockerfile,
    '--tag',
    localReference,
    buildContext,
  ]);
  if (code !== 0) {
    // Starting Docker helps only when it is not running. Otherwise Docker has printed the cause.
    if (code === null || (await docker(['info'], true)) !== 0) {
      throw new Error('Sandbox image preparation failed. Start Docker and retry the deployment.');
    }
    throw new Error(
      `Sandbox image preparation failed: \`docker build\` exited with code ${code} for ${dockerfile}. See the Docker output above.`,
    );
  }
  return {
    localReference,
    dispose: async () => {
      await docker(['image', 'rm', localReference], true);
    },
  };
}
