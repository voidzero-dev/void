import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished, vi } from 'vite-plus/test';

/** One Docker CLI call the stand-in received: its arguments and what it read on stdin. */
export type DockerCall = { args: Array<string>; stdin: string };

/**
 * Install a Docker CLI stand-in through `WRANGLER_DOCKER_BIN`. Each command, keyed by its first
 * word or its first two (`image inspect`), prints the given output and exits 0, or with `hang`
 * stays until a signal ends it. Anything else exits 0 without output.
 */
export async function stubDocker(commands: Record<string, string | 'hang'> = {}): Promise<{
  calls(): Promise<Array<DockerCall>>;
  /** The process id of a command that hangs, once it runs. */
  hungPid(): Promise<number | undefined>;
}> {
  const root = await mkdtemp(join(tmpdir(), 'void-docker-stub-'));
  const log = join(root, 'calls.log');
  const pidFile = join(root, 'hung.pid');
  const binary = join(root, 'docker');
  await writeFile(log, '');
  await writeFile(pidFile, '');
  await writeFile(
    binary,
    '#!/usr/bin/env node\n' +
      'const { appendFileSync, readFileSync } = require("node:fs");\n' +
      'const args = process.argv.slice(2);\n' +
      `const commands = ${JSON.stringify(commands)};\n` +
      'const outcome = commands[args.slice(0, 2).join(" ")] ?? commands[args[0]] ?? "";\n' +
      // `docker login --password-stdin` reads stdin; other commands get it closed.
      'let stdin = "";\n' +
      'try { stdin = readFileSync(0, "utf8"); } catch {}\n' +
      `appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, stdin }) + "\\n");\n` +
      'if (outcome === "hang") {\n' +
      `  appendFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n");\n` +
      '  // Stay until a signal ends the process. A failed test leaves it no longer than this.\n' +
      '  setTimeout(() => {}, 30000);\n' +
      '} else {\n' +
      '  process.stdout.write(outcome);\n' +
      '}\n',
  );
  await chmod(binary, 0o755);
  vi.stubEnv('WRANGLER_DOCKER_BIN', binary);
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });
  return {
    calls: async () =>
      (await readFile(log, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as DockerCall),
    hungPid: async () => {
      const text = await readFile(pidFile, 'utf8');
      // The line ends once the whole id is written.
      return text.endsWith('\n') ? Number(text) : undefined;
    },
  };
}
