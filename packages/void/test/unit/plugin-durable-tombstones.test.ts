import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vite-plus/test';
import type { VoidConfig } from '../../src/config.ts';
import { voidPlugin } from '../../src/index.ts';

vi.mock('../../src/plugin-cloudflare.ts', () => import('../helpers/cloudflare-vite-plugin.ts'));

it.each<{ binding: string; className: string; tag: string; config: VoidConfig }>([
  {
    binding: 'ROOM',
    className: 'RoomDurableObject',
    tag: 'void-durable-room-v1',
    config: { sandbox: { binding: 'ROOM', className: 'RoomDurableObject' } },
  },
  {
    binding: 'VOID_LIVE',
    className: 'VoidLiveStreamDurableObject',
    tag: 'void-durable-void-live-stream-v1',
    config: {},
  },
])(
  'exports $className once when Void reuses a removed class',
  async ({ binding, className, tag, config }) => {
    const root = await mkdtemp(join(tmpdir(), 'void-durable-tombstones-'));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, 'routes'));
    await writeFile(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
    await writeFile(join(root, 'void.json'), JSON.stringify(config));
    await writeFile(
      join(root, 'wrangler.jsonc'),
      JSON.stringify({
        durable_objects: { bindings: [{ name: binding, class_name: className }] },
        migrations: [{ tag, new_sqlite_classes: [className] }],
      }),
    );
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
    onTestFinished(() => cwd.mockRestore());

    voidPlugin();

    const entry = await readFile(join(root, '.void/entry.ts'), 'utf8');
    expect(entry.match(new RegExp(`^export .*\\b${className}\\b.*$`, 'gm'))).toHaveLength(1);
  },
);
