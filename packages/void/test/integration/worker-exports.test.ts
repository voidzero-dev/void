import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';

it.each(['dev', 'preview'])(
  'calls a named Worker export alongside generated routes in %s',
  async (script) => {
    const fixture = createIsolatedPlayground(
      join(import.meta.dirname, '../../../..'),
      'playground/websockets',
    );
    onTestFinished(() => fixture.cleanup());
    writeFileSync(
      join(fixture.root, 'service.ts'),
      `
    import { WorkerEntrypoint } from 'cloudflare:workers';
    export class Greeting extends WorkerEntrypoint {
      hello(name) { return 'Hello, ' + name; }
    }
  `,
    );
    writeFileSync(
      join(fixture.root, 'worker.exports.ts'),
      "export { Greeting as Welcome } from './service';",
    );
    writeFileSync(
      join(fixture.root, 'routes/greet.ts'),
      `
    import { defineHandler } from 'void';
    export const GET = defineHandler(async c => c.text(await c.executionCtx.exports.Welcome.hello('Void')));
  `,
    );
    if (script === 'preview') {
      execFileSync('vp', ['run', 'build'], { cwd: fixture.root, stdio: 'pipe' });
    }
    const server = await startServer(
      (port) => spawnFixtureServer(fixture.root, script, port),
      30_000,
    );
    onTestFinished(() => killChild(server.child));
    const response = await fetch(server.base + '/greet');
    expect(await response.text()).toBe('Hello, Void');
  },
  60_000,
);
