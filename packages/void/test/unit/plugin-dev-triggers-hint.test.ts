import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { devTriggersHintPlugin } from '../../src/plugin-dev-triggers-hint.ts';

const tempDirs: Array<string> = [];

async function createTempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-dev-hint-'));
  tempDirs.push(root);
  return root;
}

function fakeServer() {
  const httpServer = new EventEmitter() as EventEmitter & {
    address: () => { port: number };
  };
  httpServer.address = () => ({ port: 5173 });
  return { httpServer };
}

async function runConfigureServer(plugin: ReturnType<typeof devTriggersHintPlugin>) {
  const server = fakeServer();
  const hook = plugin.configureServer;
  const fn = typeof hook === 'function' ? hook : hook?.handler;
  if (typeof fn !== 'function') {
    throw new Error('configureServer not callable');
  }
  vi.useFakeTimers();
  try {
    await (fn as (fixture: typeof server) => void | Promise<void>)(server);
    server.httpServer.emit('listening');
    // afterServerReady prints 100 ms after 'listening'.
    vi.advanceTimersByTime(100);
  } finally {
    vi.useRealTimers();
  }
  return server;
}

describe('devTriggersHintPlugin', () => {
  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await rm(dir, { recursive: true, force: true });
    }
    vi.restoreAllMocks();
  });

  it('prints nothing when there are no crons or queues', async () => {
    const root = await createTempRoot();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runConfigureServer(devTriggersHintPlugin(root, 'dev-token-test'));
    expect(log).not.toHaveBeenCalled();
  });

  it('prints a default-mode hint with curl examples when crons exist', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'crons'), { recursive: true });
    await writeFile(
      join(root, 'crons', 'heartbeat.ts'),
      'export const cron = "0 * * * *";\nexport default async () => {};\n',
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runConfigureServer(devTriggersHintPlugin(root, 'dev-token-test'));

    const output = log.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(output).toContain('Detected 1 cron');
    expect(output).toContain('/__void/scheduled');
    expect(output).toContain('x-void-dev-trigger: dev-token-test');
    expect(output).toContain('"cron":"0 * * * *"');
  });

  it('includes queues in the count and emits a queue curl example', async () => {
    const root = await createTempRoot();
    await mkdir(join(root, 'crons'), { recursive: true });
    await mkdir(join(root, 'queues'), { recursive: true });
    await writeFile(
      join(root, 'crons', 'a.ts'),
      'export const cron = "* * * * *";\nexport default async () => {};\n',
    );
    await writeFile(
      join(root, 'crons', 'b.ts'),
      'export const cron = "0 0 * * *";\nexport default async () => {};\n',
    );
    await writeFile(join(root, 'queues', 'emails.ts'), 'export default async () => {};\n');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await runConfigureServer(devTriggersHintPlugin(root, 'dev-token-test'));

    const output = log.mock.calls.map((c) => String(c[0] ?? '')).join('\n');
    expect(output).toContain('Detected 2 crons and 1 queue');
    expect(output).toContain('/__void/queue');
    expect(output).toContain('x-void-dev-trigger: dev-token-test');
    expect(output).toContain('"queue":"emails"');
  });
});
