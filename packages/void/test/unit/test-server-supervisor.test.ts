import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vite-plus/test';
import { spawnTestServer } from '../../../../test/integration-helpers.ts';

const helpers = new URL('../../../../test/integration-helpers.ts', import.meta.url).href;

// A server that, like `vite.js dev` and workerd, ignores SIGTERM, and starts a child that does too.
const server = `
const { spawn } = require('node:child_process');
process.on('SIGTERM', () => {});
const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
console.log(process.pid + " " + child.pid);
setInterval(() => {}, 1000);
`;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function firstLine(stream: NodeJS.ReadableStream): Promise<string> {
  let output = '';
  for await (const chunk of stream) {
    output += String(chunk);
    if (output.includes('\n')) {
      return output.slice(0, output.indexOf('\n'));
    }
  }
  throw new Error(`Stream ended before a line: ${output}`);
}

describe.skipIf(process.platform === 'win32')('spawnTestServer', () => {
  let dir: string;
  const pids: Array<number> = [];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'void-server-supervisor-'));
  });

  afterEach(async () => {
    for (const pid of pids.splice(0)) {
      if (!isAlive(pid)) {
        continue;
      }
      process.kill(pid, 'SIGKILL');
    }
    await rm(dir, { recursive: true, force: true });
  });

  it('stops the server tree when the test process is killed', async () => {
    await writeFile(join(dir, 'server.cjs'), server);
    await writeFile(
      join(dir, 'test-process.mjs'),
      `import { spawnTestServer } from ${JSON.stringify(helpers)};
const child = spawnTestServer(process.execPath, ['server.cjs']);
child.stdout.once('data', (chunk) => process.stdout.write(child.pid + ' ' + chunk));
setInterval(() => {}, 1000);
`,
    );
    const testProcess = spawn(process.execPath, ['test-process.mjs'], { cwd: dir, stdio: 'pipe' });
    pids.push(testProcess.pid!);
    const serverPids = (await firstLine(testProcess.stdout)).split(' ').map(Number);
    pids.push(...serverPids);
    expect(serverPids).toHaveLength(3);
    expect(serverPids.every(Number.isInteger)).toBe(true);
    expect(serverPids.every(isAlive)).toBe(true);

    testProcess.kill('SIGKILL');
    for (const deadline = Date.now() + 10_000; Date.now() < deadline; await delay(50)) {
      if (!serverPids.some(isAlive)) {
        break;
      }
    }
    expect(serverPids.filter(isAlive)).toEqual([]);
  }, 15_000);

  it("passes on the server's exit code once the processes it left behind are stopped", async () => {
    const child = spawnTestServer(process.execPath, [
      '-e',
      `const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
console.log(String(child.pid));
process.exit(3);`,
    ]);
    const exited = once(child, 'exit');
    const leftBehind = Number(await firstLine(child.stdout));
    pids.push(leftBehind);
    expect(Number.isInteger(leftBehind)).toBe(true);
    const [code] = await exited;
    expect(code).toBe(3);
    expect(isAlive(leftBehind)).toBe(false);
  });
});
