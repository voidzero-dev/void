import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { spawnAsync } from '../../../../test/child-process.ts';
import {
  collectServerOutput,
  killChild,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { StartedServer } from '../../../../test/integration-helpers.ts';
import { readListenPort } from '../../src/plugin-workerd-preview.ts';

// For the integration tests of `target: "workerd"`, which build a copy of an app and serve the
// build with standalone workerd.

/** Runs `vp build` in the copy of an app at `root`. */
export async function build(root: string): Promise<{ status: number | null; output: string }> {
  const result = await spawnAsync('vp', ['build'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 10 * 1024 * 1024,
  });
  return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

/** Writes the file `path` of the app at `root`, with the directories on the way. */
export async function write(root: string, path: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

export async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
}

/** The source of a `void.config.ts` that selects the target, with more `fields` of the config. */
export function workerdConfig(fields = ''): string {
  return `import { defineConfig } from 'void/config';\n\nexport default defineConfig({\n  target: 'workerd',\n  worker: { compatibility_date: '2026-03-24' },\n  ${fields}\n});\n`;
}

/** The headers and the body of a request that sends `value` as JSON. */
export function json(value: unknown): { headers: Record<string, string>; body: string } {
  return { headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) };
}

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Asks again until `done` accepts the answer, for at most `ms`. Returns the last answer. */
export async function eventually<T>(
  ask: () => Promise<T>,
  done: (answer: T) => boolean,
  ms = 20_000,
): Promise<T> {
  const deadline = Date.now() + ms;
  let answer = await ask();
  while (!done(answer) && Date.now() < deadline) {
    await delay(100);
    answer = await ask();
  }
  return answer;
}

/** A client of a WebSocket route, with the messages that it has received so far. */
export type WebSocketClient = { socket: WebSocket; messages: Array<unknown> };

/** Opens a WebSocket to `url`, whose messages are JSON. Rejects when the server opens none. */
export function connectWebSocket(url: string): Promise<WebSocketClient> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const messages: Array<unknown> = [];
    socket.addEventListener('message', (event) => {
      messages.push(JSON.parse(String(event.data)));
    });
    socket.addEventListener('open', () => resolve({ socket, messages }));
    socket.addEventListener('error', () => reject(new Error(`No WebSocket at ${url}.`)));
  });
}

/** Waits until `client` has received `count` messages, and returns what it has by then. */
export function received(client: WebSocketClient, count: number): Promise<Array<unknown>> {
  return eventually(
    async () => [...client.messages],
    (messages) => messages.length >= count,
    5000,
  );
}

/** The `workerd` package that the app at `root` depends on: its binary, never one on PATH. */
export function appWorkerd(root: string): { default: string; version: string } {
  return createRequire(join(root, 'package.json'))('workerd') as {
    default: string;
    version: string;
  };
}

type WorkerdOptions = {
  /** Variables to add to the environment of workerd, such as the server env values of the app. */
  env?: Record<string, string>;
  /** Where workerd keeps the data of the app, in place of `.cloudflare/` next to the config. */
  dataDir?: string;
};

/** `workerd serve` on the build of the app at `root`, listening as `socket` says. */
function spawnWorkerd(
  root: string,
  socket: ReadonlyArray<string>,
  { env, dataDir }: WorkerdOptions,
): StartedServer['child'] {
  return spawnTestServer(
    appWorkerd(root).default,
    [
      'serve',
      '--experimental',
      ...socket,
      ...(dataDir === undefined ? [] : ['--data-dir', dataDir]),
      '.void/workerd/',
    ],
    { cwd: root, env: { ...process.env, ...env } },
  );
}

/**
 * Starts the command of the guide, `workerd serve --experimental .void/workerd/`, in the app at
 * `root`, on a free port, and waits until it answers.
 */
export function startWorkerd(root: string, options: WorkerdOptions = {}): Promise<StartedServer> {
  return startServer(
    (port) => spawnWorkerd(root, ['--socket-addr', `http=127.0.0.1:${port}`], options),
    20_000,
  );
}

/**
 * Starts standalone workerd and waits until it listens, without a request to it.
 *
 * `startWorkerd` sends requests until one is answered. A request loads the server env values on
 * its way into the Worker, so a test of work that starts before any request (an alarm, a cron
 * job, a message or a Workflow that waited) must not send one first.
 *
 * workerd listens on a port that the OS chooses, and reports it on its standard output as it
 * does to `vite preview`, which reads the same line. No port is chosen ahead, which another
 * process could take in the meantime, and nothing depends on the wording of workerd's log.
 */
export async function startWorkerdWithoutRequest(
  root: string,
  options: WorkerdOptions = {},
  timeoutMs = 20_000,
): Promise<StartedServer> {
  const child = spawnWorkerd(
    root,
    ['--socket-addr', 'http=127.0.0.1:0', '--control-fd=1'],
    options,
  );
  const output = collectServerOutput(child);
  let port: number | undefined;
  let pending = '';
  child.stdout?.on('data', (chunk) => {
    const lines = (pending + String(chunk)).split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) {
      port ??= readListenPort(line);
    }
  });
  const startedAt = Date.now();
  while (port === undefined) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`workerd stopped before it listened.\n${output()}`);
    }
    if (Date.now() - startedAt > timeoutMs) {
      await killChild(child);
      throw new Error(`workerd did not listen within ${timeoutMs} ms.\n${output()}`);
    }
    await delay(20);
  }
  return { child, port, base: `http://127.0.0.1:${port}`, output };
}

/**
 * Asks workerd to finish open requests and exit, with SIGTERM (SIGINT ends it at once), and
 * returns its exit code. The supervisor of the test server passes the signal on to workerd,
 * and exits with the code of workerd.
 */
export async function stopWorkerd(child: StartedServer['child']): Promise<number | null> {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  }
  return child.exitCode;
}
