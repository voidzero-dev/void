import { setTimeout as delay } from 'node:timers/promises';
import { collectServerOutput } from '../../../../test/integration-helpers.ts';
import type { StartedServer } from '../../../../test/integration-helpers.ts';
import { readListenPort } from '../../src/plugin-workerd-preview.ts';

/**
 * The arguments with which `workerd serve` listens on a port that the OS chooses, and writes
 * that port to its standard output as a line of JSON, in place of its `Listening on` line.
 */
const SOCKET_ARGUMENTS = ['--socket-addr', 'http=127.0.0.1:0', '--control-fd=1'];

/**
 * Starts standalone workerd and waits until it listens, without a request to it.
 *
 * `startServer` sends requests until one is answered. A request loads the server env values on
 * its way into the Worker, so a test of work that starts before any request (an alarm, a cron
 * job, a message or a Workflow that waited) must not send one first.
 *
 * `spawnWorkerd` starts `workerd serve` with the arguments it is given among its own, through
 * `spawnTestServer`. workerd then reports its port as it does to `vite preview`, which reads
 * the same line. No port is chosen ahead, which another process could take in the meantime, and
 * nothing depends on the wording of workerd's log.
 */
export async function startWorkerdWithoutRequest(
  spawnWorkerd: (socketArguments: ReadonlyArray<string>) => StartedServer['child'],
  timeoutMs = 20_000,
): Promise<StartedServer> {
  const child = spawnWorkerd(SOCKET_ARGUMENTS);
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
      throw new Error(`workerd did not listen within ${timeoutMs} ms.\n${output()}`);
    }
    await delay(20);
  }
  return { child, port, base: `http://127.0.0.1:${port}`, output };
}
