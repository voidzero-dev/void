import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import {
  createIsolatedPlayground,
  killChild,
  spawnTestServer,
  startServer,
} from '../../../../test/integration-helpers.ts';

const repository = join(import.meta.dirname, '..', '..', '..', '..');

it('keeps a built Node server running when a stream ends with a send nobody awaits', async () => {
  const playground = await createIsolatedPlayground(repository, 'playground/node-app');
  onTestFinished(() => playground.cleanup());
  // `importRows` calls back and doesn't wait, so the last send still waits when `start` returns.
  await writeFile(
    join(playground.root, 'routes/progress.ts'),
    `import { defineHandler } from 'void';
import { eventStream } from 'void/sse';
async function importRows(onProgress: (done: number) => unknown) {
  for (let done = 1; done <= 3; done++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    onProgress(done);
  }
}
export const GET = defineHandler(() =>
  eventStream(async (stream) => {
    await importRows(async (done) => {
      await stream.send({ event: 'progress', data: done });
    });
  }),
);
`,
  );
  await execFileAsync('vp', ['build'], { cwd: playground.root, stdio: 'pipe' });
  let child!: ReturnType<typeof spawnTestServer>;
  const { base } = await startServer((port) => {
    child = spawnTestServer(process.execPath, ['dist/ssr/index.js'], {
      cwd: playground.root,
      env: { ...process.env, PORT: String(port) },
    });
    return child;
  }, 20_000);
  onTestFinished(() => killChild(child));
  for (let request = 0; request < 3; request++) {
    const response = await fetch(new URL('/progress', base));
    expect((await response.text()).match(/data: \d/g)).toEqual(['data: 1', 'data: 2', 'data: 3']);
    // An unhandled rejection ends the process once the response is done.
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
    expect(child.exitCode).toBe(null);
  }
}, 120_000);
