import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';

const home = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => home.dir };
});

const { DEPLOY_LOGS_KEPT, openDeployLog } = await import('../../src/cli/log-file.ts');

describe('openDeployLog', () => {
  beforeEach(async () => {
    home.dir = await mkdtemp(join(tmpdir(), 'void-deploy-log-'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(home.dir, { recursive: true, force: true });
  });

  it('keeps only the newest deploy logs and their build logs', async () => {
    const logs = join(home.dir, '.void', 'logs');
    await mkdir(logs, { recursive: true });
    const old = (index: number) =>
      `deploy-2020-01-01T00-00-00-${String(index).padStart(3, '0')}Z-1-abc`;
    for (let index = 0; index < DEPLOY_LOGS_KEPT + 4; index++) {
      await writeFile(join(logs, `${old(index)}.jsonl`), '');
      await writeFile(join(logs, `${old(index)}.build.log`), '');
    }
    await writeFile(join(logs, 'notes.txt'), '');

    const logger = openDeployLog();
    await logger.close();

    const names = await readdir(logs);
    expect(names.filter((name) => name.endsWith('.jsonl'))).toHaveLength(DEPLOY_LOGS_KEPT);
    // The new log and the newest old ones stay; the five oldest go, build logs included.
    expect(names).toContain(logger.path!.split(/[\\/]/).at(-1));
    expect(names).not.toContain(`${old(4)}.jsonl`);
    expect(names).not.toContain(`${old(4)}.build.log`);
    expect(names).toContain(`${old(5)}.jsonl`);
    expect(names).toContain('notes.txt');
  });

  // Two deploys started at the same moment (for example two apps deployed in
  // parallel from one machine) must not interleave their records in one file.
  it('gives loggers opened in the same millisecond their own files', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-06T00:00:00.000Z'));

    const first = openDeployLog();
    const second = openDeployLog();

    expect(first.path).not.toBeNull();
    expect(second.path).not.toBeNull();
    expect(first.path).not.toBe(second.path);
    expect(first.path).toContain(String(process.pid));

    first.info('first_only');
    second.info('second_only');
    await first.close();
    await second.close();

    const firstText = await readFile(first.path!, 'utf8');
    const secondText = await readFile(second.path!, 'utf8');
    expect(firstText).toContain('first_only');
    expect(firstText).not.toContain('second_only');
    expect(secondText).toContain('second_only');
    expect(secondText).not.toContain('first_only');
  });

  // Many CLI failure paths call process.exit() right after logging. A buffered stream would
  // lose every record still in memory at that point, including deploy_end.
  it('keeps every record on disk when the process exits right after writing', async () => {
    // A file URL, not a path: import() reads a Windows drive path as a 'c:' URL scheme.
    const logFile = new URL('../../src/cli/log-file.ts', import.meta.url).href;
    const script = [
      `const { openDeployLog } = await import(${JSON.stringify(logFile)});`,
      'const log = openDeployLog();',
      "for (let i = 0; i < 100; i++) log.info('record', { i });",
      "log.error('deploy_end', undefined, { ok: false, exitCode: 1 });",
      'process.exit(1);',
    ].join('\n');
    // The child resolves homedir() from these, so its log lands in the test's home.
    const child = await spawnAsync(process.execPath, ['--input-type=module', '--eval', script], {
      env: { ...process.env, HOME: home.dir, USERPROFILE: home.dir },
      encoding: 'utf8',
    });
    expect(child.stderr).toBe('');
    expect(child.status).toBe(1);

    const logsDir = join(home.dir, '.void', 'logs');
    const files = await readdir(logsDir);
    expect(files).toHaveLength(1);
    const lines = (await readFile(join(logsDir, files[0]), 'utf8')).trimEnd().split('\n');
    expect(lines).toHaveLength(101);
    expect(JSON.parse(lines[99])).toMatchObject({ msg: 'record', i: 99 });
    expect(JSON.parse(lines[100])).toMatchObject({ msg: 'deploy_end', exitCode: 1 });
  });

  it('records deploy_end once, in the file and in the stderr mirror', async () => {
    const mirrored: Array<string> = [];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      mirrored.push(String(chunk));
      return true;
    });
    try {
      const log = openDeployLog({ mirrorToStderr: true });
      log.error('deploy_end', undefined, { ok: false, exitCode: 1 });
      log.error('deploy_end', new Error('later'), { ok: false });
      log.info('after_end');
      await log.close();

      const records = (await readFile(log.path!, 'utf8'))
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(records.map((record) => record.msg)).toEqual(['deploy_end', 'after_end']);
      expect(records[0]).toMatchObject({ ok: false, exitCode: 1 });
      expect(records[0]).not.toHaveProperty('err');
      expect(mirrored.filter((line) => line.includes('deploy_end'))).toHaveLength(1);
    } finally {
      stderr.mockRestore();
    }
  });

  it.skipIf(process.platform === 'win32')(
    'creates the file readable by its owner only',
    async () => {
      const log = openDeployLog();
      await log.close();
      expect((await stat(log.path!)).mode & 0o777).toBe(0o600);
    },
  );

  it('keeps working without a file when the log directory cannot be created', async () => {
    // A file where the directory should be makes mkdir fail.
    await rm(home.dir, { recursive: true, force: true });
    await writeFile(home.dir, '');
    try {
      const log = openDeployLog();
      expect(log.path).toBeNull();
      expect(() => log.info('ignored')).not.toThrow();
    } finally {
      await rm(home.dir, { force: true });
    }
  });
});
