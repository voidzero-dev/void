import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSync } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { scanPages } from '../../src/pages/scan.ts';
import { compileWorkerEntry } from '../../src/router/compile.ts';
import { detectHttpExports } from '../../src/router/detect-exports.ts';
import { detectWebSocketDefinition } from '../../src/router/websocket.ts';

vi.mock('vite', async (importOriginal) => {
  const vite = await importOriginal<typeof import('vite')>();
  return { ...vite, parseSync: vi.fn(vite.parseSync) };
});

describe('module exports', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'void-module-exports-'));
    vi.mocked(parseSync).mockClear();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  });

  async function write(file: string, source: string): Promise<string> {
    const path = join(dir, file);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, source);
    return path;
  }

  /** Move the clock past the window in which a file's stat is not trusted. */
  function settle(): void {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 60_000);
  }

  function parsesOf(file: string): number {
    return vi.mocked(parseSync).mock.calls.filter(([filename]) => filename.endsWith(file)).length;
  }

  it('parses each file once across readers and rescans', async () => {
    const route = await write(
      'routes/chat.ts',
      "import { defineWebSocket } from 'void/ws';\nexport const GET = () => {};\nexport default defineWebSocket({ name: 'chat' });\n",
    );
    await write('pages/index.tsx', "export const layout = false;\nexport default () => 'home';\n");
    await write(
      'pages/index.server.ts',
      'export const loader = () => ({});\nexport const revalidate = 60;\n',
    );
    settle();

    for (let scan = 0; scan < 2; scan++) {
      expect(detectHttpExports(route)).toEqual(['GET']);
      expect(detectWebSocketDefinition(route)).toMatchObject({ mode: 'socket', name: 'chat' });
      const { pages } = await scanPages(dir, { pagesDir: join(dir, 'pages') });
      expect(pages).toMatchObject([{ methods: ['loader'], revalidate: 60, layout: false }]);
    }

    expect(parsesOf('chat.ts')).toBe(1);
    expect(parsesOf('index.server.ts')).toBe(1);
    expect(parsesOf('index.tsx')).toBe(1);

    await writeFile(route, 'export const POST = () => {};\n');
    settle();
    expect(detectHttpExports(route)).toEqual(['POST']);
    expect(detectWebSocketDefinition(route)).toBeNull();
    expect(parsesOf('chat.ts')).toBe(2);
  });

  it('checks worker.exports names from the module record', async () => {
    const typeReexport = await write(
      'worker.exports.ts',
      "import type { Default } from './types';\nexport { Default as default };\nexport class Counter {}\n",
    );
    expect(() => compileWorkerEntry({ workerExports: typeReexport })).not.toThrow();

    const star = await write('star/worker.exports.ts', "export * from './classes';\n");
    expect(() => compileWorkerEntry({ workerExports: star })).toThrow(
      'worker.exports.ts: list each named export explicitly instead of using export *.',
    );

    const named = await write('default/worker.exports.ts', 'export default class {}\n');
    expect(() => compileWorkerEntry({ workerExports: named })).toThrow(
      'worker.exports.ts: Void provides the default Worker export. Use named exports.',
    );
  });
});
