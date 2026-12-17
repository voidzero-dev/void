import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';

const CLI_ENTRY = join(import.meta.dirname, '../../dist/cli/cli.mjs');
const roots: Array<string> = [];
async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-info-cli-'));
  roots.push(root);
  await mkdir(join(root, 'routes/chat'), { recursive: true });
  await writeFile(
    join(root, 'routes/chat/[room].ws.ts'),
    'export default defineRoom({ messages: {} });',
  );
  return root;
}
async function runVoid(root: string, args: Array<string>) {
  return await spawnAsync(process.execPath, [CLI_ENTRY, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      USERPROFILE: root,
      NODE_OPTIONS: process.env.NODE_OPTIONS,
    },
  });
}
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

describe('void info (subprocess)', () => {
  it('prints clean JSON without credentials', async () => {
    const root = await project();
    const result = await runVoid(root, ['info', '--json']);
    expect(result.status, result.stderr).toBe(0);
    const info = JSON.parse(result.stdout);
    expect(info.resources[0]).toMatchObject({
      name: 'chat-room',
      className: 'ChatRoomWs',
      bindingName: 'ChatRoomWs',
      nameSource: 'inferred',
    });
    expect(info.recordedResources).toEqual([]);
  });

  it('rejects invalid arguments with a structured JSON error', async () => {
    const root = await project();
    const result = await runVoid(root, ['info', '--json', '--remote']);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr)).toMatchObject({ error: 'invalid_command' });
  });
});
