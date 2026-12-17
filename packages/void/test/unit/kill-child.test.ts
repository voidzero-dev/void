import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vite-plus/test';
import { killChild } from '../../../../test/integration-helpers.ts';

// A server with two children that exits as soon as one of them does, like a package manager
// whose script dies. Stopping it kills the first child, so the server can exit while
// `killChild` is still signalling the second one (Unix) or waiting for `taskkill` (Windows).
const server = `
const { spawn } = require('node:child_process');
const children = [0, 1].map(() =>
  spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }),
);
for (const child of children) child.on('exit', () => process.exit(0));
Promise.all(children.map((child) => new Promise((resolve) => child.once('spawn', resolve)))).then(
  () => console.log('ready'),
);
setInterval(() => {}, 1000);
`;

describe('killChild', () => {
  it('returns once a server that exits mid-shutdown has exited', async () => {
    const child = spawn(process.execPath, ['-e', server], { stdio: ['ignore', 'pipe', 'inherit'] });
    for await (const chunk of child.stdout) {
      if (String(chunk).includes('ready')) {
        break;
      }
    }

    const started = performance.now();
    await killChild(child);

    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    // `killChild` falls back to SIGKILL after 5 seconds without an `exit` event.
    expect(performance.now() - started).toBeLessThan(4000);
  }, 15_000);
});
