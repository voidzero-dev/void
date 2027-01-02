// Platform scripts import this file into a program that also loads Workers types, which declare
// `process` as `any`. Load the Node types first, so that `process` keeps its Node type there.
/// <reference types="node" />
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams, SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { basename, dirname, join, relative } from 'node:path/posix';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { execAsync } from './child-process.ts';
import { pathExists } from './path-exists.ts';

export { createPackageFixtureDir } from './fixture-dir.ts';

/**
 * Timeout multiplier for Windows CI runners, which are 2–3× slower
 * for builds and server startup.
 */
const CI_TIMEOUT_SCALE = process.platform === 'win32' ? 3 : 1;

/** How many ports startServer() tries before it gives up. */
const START_ATTEMPTS = 3;

const GENERATED_PLAYGROUND_ENTRIES = new Set([
  '.astro',
  '.cloudflare',
  '.next',
  '.nuxt',
  '.output',
  '.react-router',
  '.svelte-kit',
  '.tanstack',
  '.void',
  '.void-wrangler.jsonc',
  '.vite-cloud',
  '.wrangler',
  'build',
  'dist',
  'node_modules',
]);

export type IsolatedPlayground = {
  root: string;
  workspacePath: string;
  cleanup: () => Promise<void>;
};

function shouldCopyPlaygroundPath(sourceRoot: string, path: string): boolean {
  const normalizedSourceRoot = sourceRoot.replaceAll('\\', '/');
  const normalizedPath = path.replaceAll('\\', '/');
  const relativePath = relative(normalizedSourceRoot, normalizedPath);
  const topLevelEntry = relativePath.split('/')[0];
  return relativePath === '' || !GENERATED_PLAYGROUND_ENTRIES.has(topLevelEntry);
}

/** An app on Node.js brings this package, which the Pages playgrounds don't have. */
export async function linkNodeServer(root: string): Promise<void> {
  const source = '../playground/node-app/node_modules/@hono/node-server';
  const target = join(root, 'node_modules/@hono/node-server');
  await mkdir(dirname(target), { recursive: true });
  await symlink(
    await realpath(fileURLToPath(new URL(source, import.meta.url))),
    target,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
}

export async function linkFixtureDependencies(
  sourceNodeModules: string,
  fixtureNodeModules: string,
  exclude: ReadonlyArray<string>,
): Promise<void> {
  const linkDependency = async (source: string, destination: string) =>
    await symlink(
      await realpath(source),
      destination,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
  // Linking the whole directory leaves pnpm's relative package links behind
  // a Windows junction at a different depth. Pin each package's real target.
  await Promise.all(
    (await readdir(sourceNodeModules, { withFileTypes: true })).map(async (entry) => {
      if (exclude.includes(entry.name)) {
        return;
      }
      if (!entry.isDirectory() && !entry.isSymbolicLink()) {
        return;
      }
      if (entry.name.startsWith('.') && entry.name !== '.bin') {
        return;
      }
      const source = join(sourceNodeModules, entry.name);
      const destination = join(fixtureNodeModules, entry.name);
      if (entry.name.startsWith('@')) {
        await mkdir(destination);
        await Promise.all(
          (await readdir(source)).map((name) =>
            linkDependency(join(source, name), join(destination, name)),
          ),
        );
      } else {
        await linkDependency(source, destination);
      }
    }),
  );
}

/**
 * Copies a playground outside the workspace package globs so concurrent task-graph scans never
 * discover a manifest while the fixture is created or removed. Run Vite+ directly from the copy.
 * Dependencies stay linked to the installed source tree; generated state is deliberately not copied.
 */
export async function createIsolatedPlayground(
  workspaceRoot: string,
  sourceWorkspacePath: string,
): Promise<IsolatedPlayground> {
  const sourceRoot = join(workspaceRoot, sourceWorkspacePath);
  const playgroundLocal = join(workspaceRoot, 'playground-local', '.test-fixtures');
  await mkdir(playgroundLocal, { recursive: true });
  const root = await mkdtemp(join(playgroundLocal, `test-${basename(sourceWorkspacePath)}-`));

  await cp(sourceRoot, root, {
    recursive: true,
    filter(path) {
      // `cpSync` reports native backslash paths on Windows, while these workspace paths are
      // normalized to forward slashes. Normalize before using the POSIX path helpers or the
      // top-level `node_modules` directory is copied into the isolated dependency tree.
      return shouldCopyPlaygroundPath(sourceRoot, path);
    },
  });

  const sourceNodeModules = join(sourceRoot, 'node_modules');
  if (await pathExists(sourceNodeModules)) {
    const fixtureNodeModules = join(root, 'node_modules');
    await mkdir(fixtureNodeModules);
    // Kit 3 writes project-specific generated configs in $app.
    await linkFixtureDependencies(sourceNodeModules, fixtureNodeModules, ['$app']);
  }

  // Avoid duplicate workspace package names when multiple copies exist concurrently.
  const packagePath = join(root, 'package.json');
  const packageJson = JSON.parse(await readFile(packagePath, 'utf8')) as { name?: string };
  packageJson.name = `${packageJson.name ?? basename(sourceWorkspacePath)}-${basename(root)}`;
  await writeFile(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);

  return {
    root,
    workspacePath: relative(workspaceRoot, root),
    async cleanup() {
      await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    },
  };
}

/** Returns a port that is free right now. Another process can still take it before use. */
async function getFreePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

export type WaitForServerOptions = {
  expectBody?: string;
  rejectBody?: string;
  expectStatus?: number;
  isAlive?: () => boolean;
  /** Answers on the URL count only once this returns true. */
  isReady?: () => boolean;
  requestTimeoutMs?: number;
  diagnostics?: () => string;
};

export type StartServerOptions = Omit<
  WaitForServerOptions,
  'isAlive' | 'isReady' | 'diagnostics'
> & {
  /**
   * Pass `false` for a server that does not print its URL (Nuxt under Vitest). Answers then count
   * as soon as they match, so also pass an `expectBody` that only this app serves.
   */
  printsUrl?: boolean;
};

export type StartedServer = {
  child: ReturnType<typeof spawn>;
  port: number;
  /** `http://127.0.0.1:<port>` */
  base: string;
  /** The server's recent stdout and stderr. */
  output: () => string;
};

/**
 * Starts a server on a free port and waits until it answers.
 *
 * The server binds its port seconds after the port is chosen, and another process can take
 * the port in that time. `spawnServer` must make the server stop instead of moving to the
 * next port (pass `--strictPort` to Vite): a server that moves can take the port of another
 * test that is starting at the same time. When the server reports that its port is taken,
 * it is started again on a new port.
 *
 * Another process that takes the port can also answer on it. So answers count only after the
 * server prints its own URL with the port, which it does once it listens: Vite and Astro print
 * `Local: http://127.0.0.1:<port>/`, and the Node, Bun and Deno servers print
 * `Listening on http://…:<port>`.
 */
/**
 * Send a WebSocket upgrade request and resolve with the status of a non-upgrade response.
 * Rejects if the server upgrades the connection or drops it.
 */
export function requestWebSocketUpgrade(
  url: string,
  headers: Record<string, string> = {},
): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, {
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
        ...headers,
      },
    });
    request.on('response', (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on('upgrade', (_response, socket) => {
      socket.destroy();
      reject(new Error(`Expected ${url} not to upgrade`));
    });
    request.on('error', reject);
    request.end();
  });
}

export async function startServer(
  spawnServer: (port: number) => ReturnType<typeof spawn>,
  timeoutMs: number,
  { printsUrl = true, ...options }: StartServerOptions = {},
): Promise<StartedServer> {
  for (let attempt = 1; ; attempt++) {
    const port = await getFreePort();
    const child = spawnServer(port);
    const output = collectServerOutput(child);
    const closed = new Promise((resolve) => {
      child.once('close', resolve);
    });
    const base = `http://127.0.0.1:${port}`;
    const exited = () => child.exitCode !== null || child.signalCode !== null;
    // Vite without `--strictPort` (Astro) keeps running and moves to the next port.
    const moved = () => output().includes(`Port ${port} is in use`);
    const listeningLine = new RegExp(
      String.raw`(?:Local:?|Listening on)\s+https?://[^\s/]+:${port}(?!\d)`,
    );
    let listening = false;
    try {
      await waitForServer(base, timeoutMs, {
        ...options,
        isAlive: () => !exited() && !moved(),
        isReady: () =>
          !printsUrl || (listening ||= listeningLine.test(stripVTControlCharacters(output()))),
        diagnostics: output,
      });
      return { child, port, base, output };
    } catch (error) {
      if (exited()) {
        // The last output can arrive after the exit.
        await Promise.race([closed, delay(1000)]);
      }
      // Vite with `--strictPort`, Node, Bun and Deno exit with one of these messages.
      const portTaken = moved() || (exited() && /already in use|EADDRINUSE/.test(output()));
      await killChild(child);
      if (!portTaken) {
        throw error;
      }
      if (attempt === START_ATTEMPTS) {
        throw new Error(`Another process took the server port ${START_ATTEMPTS} times`, {
          cause: error,
        });
      }
      console.warn(`Another process took port ${port}; starting the server on a new port.`);
    }
  }
}

/**
 * Spawns the `dev`, `preview` or another server script of an isolated playground copy; pass it
 * to {@link startServer}. Tests never serve or build a playground in its source directory: the
 * generated output would change the inputs of the workspace build and of other test files.
 */
export function spawnFixtureServer(
  fixtureRoot: string,
  script: string,
  port: number,
  env: NodeJS.ProcessEnv = {},
): ReturnType<typeof spawn> {
  return spawnTestServer(
    'vp',
    ['run', script, '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    {
      cwd: fixtureRoot,
      env: { ...process.env, VOID_INSPECTOR_PORT: 'false', ...env },
    },
  );
}

const SERVER_SUPERVISOR = fileURLToPath(new URL('server-supervisor.ts', import.meta.url));

/**
 * Spawns a server that a test starts and stops, such as `vp dev` or a built app. Use it instead
 * of `spawn` for every process that keeps running until the test stops it.
 *
 * The server runs under `server-supervisor.ts`, which stops the server's whole process tree when
 * the test process is gone, even after SIGKILL. Otherwise the server would keep running, and a
 * Vite+ process in its tree would keep `vp run test` waiting for it. The server's stdin is
 * ignored and its stdout and stderr are piped to the test process, never inherited.
 */
export function spawnTestServer(
  command: string,
  args: ReadonlyArray<string>,
  options: Omit<SpawnOptions, 'stdio' | 'detached' | 'shell'> = {},
): ChildProcessWithoutNullStreams {
  return spawn(process.execPath, [SERVER_SUPERVISOR, command, ...args], {
    ...options,
    stdio: 'pipe',
    // Outside the test's process group: when a signal kills the whole group, the supervisor
    // survives it and stops the server.
    detached: process.platform !== 'win32',
  });
}

export async function waitForServer(
  url: string,
  timeoutMs: number,
  options?: WaitForServerOptions,
): Promise<void> {
  const effectiveTimeout = timeoutMs * CI_TIMEOUT_SCALE;
  const start = Date.now();
  while (Date.now() - start < effectiveTimeout) {
    if (options?.isAlive && !options.isAlive()) {
      throw new Error(`Server stopped while waiting for ${url}\n${options.diagnostics?.() ?? ''}`);
    }
    if (options?.isReady && !options.isReady()) {
      await delay(200);
      continue;
    }
    try {
      const remainingMs = effectiveTimeout - (Date.now() - start);
      const response = await fetch(url, {
        signal: AbortSignal.timeout(Math.min(options?.requestTimeoutMs ?? 5000, remainingMs)),
      });
      const statusMatches =
        options?.expectStatus === undefined
          ? response.status > 0
          : response.status === options.expectStatus;
      if (statusMatches) {
        if (!options?.expectBody && !options?.rejectBody) {
          return;
        }
        const body = await response.text();
        if (
          (!options.expectBody || body.includes(options.expectBody)) &&
          (!options.rejectBody || !body.includes(options.rejectBody))
        ) {
          return;
        }
      }
    } catch {
      // retry
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
  }
  throw new Error(
    `Timed out waiting for server at ${url} (waited ${effectiveTimeout}ms, scale=${CI_TIMEOUT_SCALE})\n${options?.diagnostics?.() ?? ''}`,
  );
}

/** Drain both pipes during startup and retain bounded diagnostics for failures. */
export function collectServerOutput(child: ReturnType<typeof spawn>): () => string {
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk) => {
    stdout = (stdout + String(chunk)).slice(-16_000);
  });
  child.stderr?.on('data', (chunk) => {
    stderr = (stderr + String(chunk)).slice(-16_000);
  });
  return () => `Server stdout:\n${stdout}\nServer stderr:\n${stderr}`;
}

export async function killChild(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    let descendants: Array<number> = [];
    // Listen before signalling: the child can exit while `taskkill` or `pgrep` runs, and an
    // `exit` event emitted before this listener is lost.
    const exited = once(child, 'exit');
    if (process.platform === 'win32' && child.pid) {
      // On Windows, SIGTERM doesn't propagate to child processes.
      // Use taskkill /T to kill the entire process tree (e.g. workerd.exe).
      try {
        await execAsync(`taskkill /pid ${child.pid} /T /F`, { stdio: 'ignore' });
      } catch {
        // Process may have already exited
      }
    } else if (child.pid) {
      // On Unix, SIGTERM only reaches the direct child (e.g. pnpm).
      // Grandchildren like vite → miniflare → workerd are NOT signalled
      // and become orphans that hold resource locks (D1 SQLite, ports).
      // Walk the process tree bottom-up so every descendant is killed.
      descendants = (await killTree(child.pid, 'SIGTERM')).filter((pid) => pid !== child.pid);
    } else {
      child.kill('SIGTERM');
    }
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        exited,
        new Promise((resolve) => {
          deadline = setTimeout(resolve, 5000);
        }),
      ]);
    } finally {
      clearTimeout(deadline);
    }
    if (child.exitCode === null && child.signalCode === null) {
      if (process.platform !== 'win32' && child.pid) {
        await killTree(child.pid, 'SIGKILL');
      } else {
        child.kill('SIGKILL');
      }
    }
    // A descendant can outlive the process that started it and keep writing into the fixture
    // while it shuts down. Wait for all of them, so the caller can remove the directory.
    const patience = Date.now() + 5000;
    while (descendants.some(isAlive) && Date.now() < patience) {
      await delay(25);
    }
    for (const pid of descendants) {
      if (!isAlive(pid)) {
        continue;
      }
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Process may have already exited
      }
    }
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Signals a process and its descendants, deepest first, and returns every signalled pid. */
async function killTree(pid: number, signal: NodeJS.Signals): Promise<Array<number>> {
  // Find direct children before killing the parent, because once the
  // parent dies its children are reparented to init and pgrep -P won't
  // find them anymore.
  let childPids: Array<number> = [];
  try {
    childPids = (await execAsync(`pgrep -P ${pid}`, { encoding: 'utf8' }))
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(Number);
  } catch {
    // pgrep exits 1 when no children are found
  }
  const signalled: Array<number> = [];
  for (const childPid of childPids) {
    signalled.push(...(await killTree(childPid, signal)));
  }
  try {
    process.kill(pid, signal);
  } catch {
    // Process may have already exited
  }
  return [...signalled, pid];
}
