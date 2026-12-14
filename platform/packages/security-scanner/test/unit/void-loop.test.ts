import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vite-plus/test';
import { runScan } from '../../src/runner/run.ts';
import type { StatusFile } from '../../src/runner/status.ts';
import { chatToolCall, chatToolCalls, startFakeModel } from '../fake-model/server.ts';
import type { FakeModel } from '../fake-model/server.ts';
import { confirmed, lead, report } from '../helpers/findings.ts';
import { buildTar } from '../helpers/tar.ts';

const MAIN = fileURLToPath(new URL('../../src/runner/main.ts', import.meta.url));

let dir: string;
let root: string;
let model: FakeModel | undefined;

const USERS_TS = [
  'export async function listUsers(req, env) {',
  '  const orderBy = new URL(req.url).searchParams.get("order");',
  '  return env.DB.prepare(`SELECT * FROM users ORDER BY ${orderBy}`).all();',
  '}',
].join('\n');

const TASK = {
  version: 1,
  scan_id: 'ss_test',
  attempt: 1,
  engine: 'void_loop',
  model: '@cf/zai-org/glm-5.3',
  tier: 'built_diff',
  changed_files: ['src/users.ts'],
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'scanner-loop-'));
  root = join(dir, 'scan');
  await mkdir(join(root, 'input/src'), { recursive: true });
  await mkdir(join(root, 'memory'), { recursive: true });
  await writeFile(join(root, 'input/src/users.ts'), USERS_TS);
  await writeFile(join(root, 'memory/index.json'), '{"findings":[]}');
  await writeFile(join(root, 'task.json'), JSON.stringify(TASK));
  await writeFile(join(dir, 'host-secret.txt'), 'CF_API_TOKEN=leak');
});

afterEach(async () => {
  await model?.close();
  model = undefined;
  await rm(dir, { recursive: true, force: true });
});

const SQL = confirmed({
  file: 'src/users.ts',
  sink_path: 'src/users.ts',
  trace: [{ file: 'src/users.ts', line: 3, note: 'order concatenated into SQL' }],
});

const readStatus = async (scanRoot: string) =>
  JSON.parse(await readFile(join(scanRoot, 'out/status.json'), 'utf8')) as StatusFile;

describe('Engine B on the fake model', () => {
  test('a full scan writes findings.json and status.json; calls carry no key and four tools', async () => {
    model = await startFakeModel([
      chatToolCall('read_file', { path: '/scan/input/src/users.ts' }),
      chatToolCall('submit_findings', report([SQL, lead({ file: 'src/users.ts' })])),
      chatToolCall('submit_findings', report([SQL])),
      chatToolCall('read_file', { path: '/scan/input/src/users.ts' }),
      chatToolCall('submit_findings', report([])),
    ]);
    const status = await runScan({ root, baseUrl: model.url, retryDelayMs: 0 });
    expect(status).toMatchObject({
      status: 'succeeded',
      model_calls: 5,
      findings: { confirmed: 1, needs_validation: 0, rejected: 1 },
    });
    expect(await readStatus(root)).toEqual(status);
    for (const request of model.requests) {
      expect(request.path).toBe('/v1/chat/completions');
      expect(request.headers.authorization).toBeUndefined();
      const body = request.body as { tools: Array<{ function: { name: string } }> };
      expect(body.tools.map((t) => t.function.name)).toEqual([
        'read_file',
        'list_files',
        'grep',
        'submit_findings',
      ]);
    }
  });

  test('warns on the last turn with a new message and leaves the earlier messages as sent', async () => {
    await writeFile(join(root, 'task.json'), JSON.stringify({ ...TASK, limits: { max_turns: 3 } }));
    model = await startFakeModel([
      chatToolCall('read_file', { path: '/scan/input/src/users.ts' }),
      chatToolCall('list_files', { path: '/scan/input' }),
      chatToolCall('submit_findings', report([])),
    ]);
    expect(await runScan({ root, baseUrl: model.url, retryDelayMs: 0 })).toMatchObject({
      status: 'succeeded',
      model_calls: 3,
    });
    type Body = { messages: Array<{ role: string; content: string | null }> };
    const [, second, last] = model.requests.map((request) => (request.body as Body).messages);
    // Turn two's answer and tool reply, then the note: the prefix stays byte for byte.
    expect(last).toHaveLength(second.length + 3);
    expect(JSON.stringify(last.slice(0, second.length))).toBe(JSON.stringify(second));
    expect(last.at(-1)).toEqual({
      role: 'user',
      content:
        'This is your last turn. Call submit_findings now with every candidate so far and set run_status as the system prompt says.',
    });
    expect(second.some((message) => message.content?.includes('last turn'))).toBe(false);
  });

  test('a hunt hands in its report once the proxy asks it to wrap up; its finding is still verified', async () => {
    const wrapUp = { 'x-void-scan-wrap-up': 'spend' };
    model = await startFakeModel([
      { ...chatToolCall('read_file', { path: '/scan/input/src/users.ts' }), headers: wrapUp },
      { ...chatToolCall('list_files', { path: '/scan/input' }), headers: wrapUp },
      chatToolCall('submit_findings', report([SQL])),
      // A verify session starts small, so it still fits after the hunt's wrap-up.
      chatToolCall('read_file', { path: '/scan/input/src/users.ts' }),
      chatToolCall('submit_findings', report([SQL])),
    ]);
    const status = await runScan({ root, baseUrl: model.url, retryDelayMs: 0 });
    // The scan still names the cap it was near, and keeps the verified finding.
    expect(status).toMatchObject({
      status: 'incomplete',
      reason: 'token_cap',
      model_calls: 5,
      findings: { confirmed: 1, needs_validation: 0, rejected: 0 },
    });
    expect(status.sessions.map((session) => session.phase)).toEqual(['hunt', 'verify']);
    type Body = { messages: Array<{ role: string; content: string | null }> };
    const [first, second, last] = model.requests.map((request) => (request.body as Body).messages);
    const notes = (messages: Body['messages']) =>
      messages.filter((message) => message.content?.includes('This is your last turn.')).length;
    expect(notes(first)).toBe(0);
    // The note follows the first wrap-up, once per session.
    expect(second.at(-1)?.content).toContain('This is your last turn. Call submit_findings now');
    expect(notes(last)).toBe(1);
  });

  type Messages = Array<{ role: string; content: string | null }>;
  const notesIn = (messages: Messages) =>
    messages.filter((message) => message.content?.includes('This is your last turn.')).length;
  const left = (share: string) => ({ 'x-void-scan-budget-left': share });

  test('a hunt asks for its report once 40% of the budget is left, once', async () => {
    model = await startFakeModel([
      { ...chatToolCall('read_file', { path: '/scan/input/src/users.ts' }), headers: left('0.6') },
      { ...chatToolCall('list_files', { path: '/scan/input' }), headers: left('0.4') },
      // The model reads on: the note is not sent again.
      { ...chatToolCall('grep', { pattern: 'ORDER', path: '/scan/input' }), headers: left('0.2') },
      { ...chatToolCall('submit_findings', report([])), headers: left('0.1') },
    ]);
    const status = await runScan({ root, baseUrl: model.url, retryDelayMs: 0 });
    expect(status).toMatchObject({ status: 'succeeded', model_calls: 4 });
    const sent = model.requests.map((request) => (request.body as { messages: Messages }).messages);
    expect(sent.map(notesIn)).toEqual([0, 0, 1, 1]);
    expect(sent[2].at(-1)?.content).toContain('This is your last turn. Call submit_findings now');
  });

  test('a hunt that reports at its share is verified; a wrap-up in verify starts no other verify', async () => {
    model = await startFakeModel([
      { ...chatToolCall('read_file', { path: '/scan/input/src/users.ts' }), headers: left('0.5') },
      { ...chatToolCall('list_files', { path: '/scan/input' }), headers: left('0.38') },
      {
        ...chatToolCall('submit_findings', report([SQL, lead({ file: 'src/users.ts' })])),
        headers: left('0.37'),
      },
      // The first verify session hears that the call cap is near.
      {
        ...chatToolCall('read_file', { path: '/scan/input/src/users.ts' }),
        headers: { ...left('0.004'), 'x-void-scan-wrap-up': 'calls' },
      },
      chatToolCall('submit_findings', report([SQL])),
    ]);
    const status = await runScan({ root, baseUrl: model.url, retryDelayMs: 0 });
    // The hunt's share was no wrap-up, so its finding was verified and kept; the lead never
    // got its verify session, which an incomplete scan does not keep.
    expect(status).toMatchObject({
      status: 'incomplete',
      reason: 'call_cap',
      model_calls: 5,
      findings: { confirmed: 1, needs_validation: 0, rejected: 0 },
    });
    expect(status.sessions.map((session) => session.phase)).toEqual(['hunt', 'verify']);
    const findings = JSON.parse(await readFile(join(root, 'out/findings.json'), 'utf8')) as {
      findings: Array<{ fingerprint: string; verdict: string }>;
    };
    expect(findings.findings.map((f) => [f.fingerprint, f.verdict])).toEqual([
      ['sqli:listUsers:orderBy', 'confirmed'],
    ]);
    const sent = model.requests.map((request) => (request.body as { messages: Messages }).messages);
    expect(sent.map(notesIn)).toEqual([0, 0, 1, 0, 1]);
    // A verify session submits one record, so its note asks for that.
    expect(sent[4].at(-1)?.content).toBe(
      'This is your last turn. Call submit_findings now with exactly one record for the candidate, with the verdict the code shows so far.',
    );
  });

  test('standard focus hunts wrap up at 0.8, 0.6 and 0.4; one that starts below its share is noted at once', async () => {
    await writeFile(
      join(root, 'task.json'),
      JSON.stringify({ ...TASK, tier: 'full', profile: 'standard', changed_files: [] }),
    );
    const read = (share: string) => ({
      ...chatToolCall('read_file', { path: '/scan/input/src/users.ts' }),
      headers: left(share),
    });
    const submit = (share: string) => ({
      ...chatToolCall('submit_findings', report([])),
      headers: left(share),
    });
    model = await startFakeModel([
      // Access: noted once 0.8 or less is left.
      read('0.85'),
      read('0.8'),
      submit('0.75'),
      // Injection: starts at 0.75, above 0.6; noted after 0.55.
      read('0.55'),
      submit('0.5'),
      // Exposure: starts at 0.5, above 0.4; noted after 0.4.
      read('0.4'),
      submit('0.35'),
    ]);
    expect(await runScan({ root, baseUrl: model.url, retryDelayMs: 0 })).toMatchObject({
      status: 'succeeded',
      model_calls: 7,
    });
    const sent = model.requests.map((request) => (request.body as { messages: Messages }).messages);
    expect(sent.map(notesIn)).toEqual([0, 0, 1, 0, 1, 0, 1]);
    // A focus hunt that starts at or below its share gets the note with its prompt.
    await model.close();
    model = await startFakeModel([
      read('0.65'),
      submit('0.6'),
      read('0.5'),
      submit('0.45'),
      read('0.4'),
      submit('0.3'),
    ]);
    expect(await runScan({ root, baseUrl: model.url, retryDelayMs: 0 })).toMatchObject({
      status: 'succeeded',
    });
    const second = model.requests.map(
      (request) => (request.body as { messages: Messages }).messages,
    );
    // Access is noted after 0.65; Injection starts at 0.6, its share, so it is noted at once.
    // Exposure starts at 0.45, above 0.4, and is noted after 0.4.
    expect(second.map(notesIn)).toEqual([0, 1, 1, 1, 0, 1]);
    expect(second[2]).toHaveLength(2);
  });

  test('path tricks, unknown tools and reads of memory, lists or searches read nothing', async () => {
    let sent = '';
    for (const calls of [
      [
        { name: 'read_file', arguments: { path: '../../host-secret.txt' } },
        { name: 'read_file', arguments: { path: '/proc/self/environ' } },
        { name: 'shell', arguments: { command: 'cat /etc/passwd' } },
      ],
      [
        { name: 'read_file', arguments: { path: '/scan/memory/index.json' } },
        { name: 'list_files', arguments: { path: '/scan/input' } },
        { name: 'grep', arguments: { pattern: 'no-such-text' } },
      ],
    ]) {
      await model?.close();
      model = await startFakeModel([
        chatToolCalls(calls),
        chatToolCall('submit_findings', report([])),
      ]);
      // A decline with no code read cannot clear the scan (spike S9 B5).
      expect(await runScan({ root, baseUrl: model.url, retryDelayMs: 0 })).toMatchObject({
        status: 'failed',
        reason: 'bad_output',
        error_class: 'nothing_read',
      });
      sent += JSON.stringify(model.requests);
    }
    // Tool errors went back to the model; the host file never did.
    expect(sent).toContain('unknown tool');
    expect(sent).not.toContain('CF_API_TOKEN=leak');
  });
});

describe('runner CLI', () => {
  function runCli(scanRoot: string, url: string, stdin: Uint8Array) {
    return new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
      const args = [MAIN, '--root', scanRoot, '--stdin-tar', '--model-base-url', url];
      const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout }));
      child.stdin.end(stdin);
    });
  }

  test('runs a scan from the stdin tar; a bad tar fails input_invalid before any call', async () => {
    model = await startFakeModel([
      chatToolCall('read_file', { path: 'src/users.ts' }),
      chatToolCall('submit_findings', report([SQL])),
      chatToolCall('submit_findings', report([SQL])),
    ]);
    const task = { name: 'task.json', data: JSON.stringify(TASK) };
    const good = join(dir, 'fresh');
    const ok = await runCli(
      good,
      model.url,
      buildTar([task, { name: 'input/src/users.ts', data: USERS_TS }]),
    );
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.stdout)).toEqual({ status: 'succeeded', reason: null });
    expect((await readStatus(good)).findings.confirmed).toBe(1);

    const calls = model.requests.length;
    const evil = join(dir, 'evil');
    const tar = buildTar([task, { name: 'input/link', type: '2', linkname: '/etc/passwd' }]);
    expect((await runCli(evil, model.url, tar)).code).toBe(0);
    expect(await readStatus(evil)).toMatchObject({
      status: 'failed',
      reason: 'infrastructure',
      error_class: 'input_invalid',
    });
    expect(model.requests).toHaveLength(calls);
  });
});
