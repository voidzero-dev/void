import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { chooseCloudflareAccount } from '../../src/cli/cloudflare-account-picker.ts';
import type { CloudflareAccount, CloudflareAuthRunResult } from '../../src/cli/cloudflare-auth.ts';
import { connectCloudflare } from '../../src/cli/cloudflare-connect.ts';
import { chooseCloudflareDeployAccount } from '../../src/cli/deploy-cloudflare-auth.ts';
import { highlightCommands, log } from '../../src/cli/output.ts';

const mocks = vi.hoisted(() => ({
  select: vi.fn(),
  whoami: vi.fn<() => CloudflareAuthRunResult>(),
}));
vi.mock('../../src/cli/interactive-prompts.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/interactive-prompts.ts')>()),
  select: mocks.select,
}));
vi.mock('../../src/cli/cloudflare-auth.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/cli/cloudflare-auth.ts')>()),
  createBundledCloudflareAuthRunner: () => mocks.whoami,
}));
vi.mock('../../src/cli/cloudflare-account-picker.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/cli/cloudflare-account-picker.ts')>();
  return { chooseCloudflareAccount: vi.fn(actual.chooseCloudflareAccount) };
});

const TWO_ACCOUNTS = [
  { id: 'one', name: 'One' },
  { id: 'two', name: 'Two' },
];
// Commands lose their backticks when the terminal shows color, as in CI.
const shown = (note: string) => stripVTControlCharacters(highlightCommands(note));
const LOGIN_NOTE = shown(
  'Only accounts the signed-in Cloudflare user can access are available. For another, run ' +
    '`void cloudflare login` as a user who can access it, or in CI set `CLOUDFLARE_ACCOUNT_ID` ' +
    'with a `CLOUDFLARE_API_TOKEN` for it.',
);

let root: string;
let output: Array<string>;

function signedIn(
  accounts: ReadonlyArray<CloudflareAccount>,
  authType = 'OAuth Token',
): CloudflareAuthRunResult {
  return { status: 0, stdout: '', stderr: '', data: { loggedIn: true, accounts, authType } };
}

const terminals = [process.stdin, process.stdout].map((stream) => ({
  stream,
  descriptor: Object.getOwnPropertyDescriptor(stream, 'isTTY'),
}));

function setTerminal(interactive: boolean): void {
  for (const { stream } of terminals) {
    Object.defineProperty(stream, 'isTTY', { configurable: true, value: interactive });
  }
}

const deploy = () =>
  chooseCloudflareDeployAccount({
    beforeWranglerRun: () => true,
    configPath: join(root, 'wrangler.jsonc'),
    root,
    runWrangler: () => ({ ...mocks.whoami(), status: 0 }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  root = mkdtempSync(join(tmpdir(), 'void-cf-account-picker-'));
  for (const name of [
    'CLOUDFLARE_ACCOUNT_ID',
    'CF_ACCOUNT_ID',
    'CLOUDFLARE_API_TOKEN',
    'CF_API_TOKEN',
    'CLOUDFLARE_API_KEY',
    'CF_API_KEY',
    'CLOUDFLARE_ENV',
    'CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH',
  ]) {
    vi.stubEnv(name, '');
  }
  output = [];
  for (const level of ['info', 'step'] as const) {
    vi.spyOn(log, level).mockImplementation((message) => {
      output.push(`${level}: ${stripVTControlCharacters(String(message))}`);
    });
  }
  mocks.select.mockImplementation(() => {
    output.push('prompt: Choose a Cloudflare account:');
    return 'two';
  });
  mocks.whoami.mockReturnValue(signedIn(TWO_ACCOUNTS));
  setTerminal(true);
});

afterEach(() => {
  for (const { stream, descriptor } of terminals) {
    if (descriptor) {
      Object.defineProperty(stream, 'isTTY', descriptor);
    } else {
      delete (stream as { isTTY?: boolean }).isTTY;
    }
  }
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe.each([
  ['void deploy', deploy],
  ['void connect', () => connectCloudflare(root, true)],
])('%s', (_, choose) => {
  it('explains where the account list comes from before the prompt', async () => {
    await choose();

    expect(chooseCloudflareAccount).toHaveBeenCalledOnce();
    expect(output).toEqual([
      `info: ${LOGIN_NOTE}`,
      'prompt: Choose a Cloudflare account:',
      ...output.slice(2, -1),
      'step: Configured Cloudflare account: Two',
    ]);
    expect(readFileSync(join(root, 'wrangler.jsonc'), 'utf8')).toContain('"account_id": "two"');
  });

  it('gives the same note when the only account is picked without a prompt', async () => {
    mocks.whoami.mockReturnValue(signedIn([{ id: 'one', name: 'One' }]));

    await choose();

    expect(chooseCloudflareAccount).toHaveBeenCalledOnce();
    expect(mocks.select).not.toHaveBeenCalled();
    expect(output.slice(-2)).toEqual([
      'step: Configured Cloudflare account: One',
      `info: ${LOGIN_NOTE}`,
    ]);
  });

  it('names the API token as what limits the list', async () => {
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'synthetic-token');
    mocks.whoami.mockReturnValue(signedIn(TWO_ACCOUNTS, 'API Token'));

    await choose();

    expect(output[0]).toBe(
      `info: ${shown('Only accounts `CLOUDFLARE_API_TOKEN` can access are available. For another, use a token that can access it.')}`,
    );
    expect(output.join('\n')).not.toContain('void cloudflare login');
  });
});

it('keeps each command’s own error when several accounts are listed without a terminal', async () => {
  setTerminal(false);
  await expect(deploy()).rejects.toThrow(
    'Multiple Cloudflare accounts are available. Set CLOUDFLARE_ACCOUNT_ID in CI, or run `void init` interactively',
  );
  await expect(connectCloudflare(root, false)).rejects.toThrow(
    'connect: Multiple Cloudflare accounts are available. Set CLOUDFLARE_ACCOUNT_ID.',
  );
  expect(mocks.select).not.toHaveBeenCalled();
});

it('uses an account the project already names without the note', async () => {
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'two');

  await connectCloudflare(root, true);

  expect(mocks.select).not.toHaveBeenCalled();
  expect(output.filter((line) => line.startsWith('info: Only accounts'))).toEqual([]);
  expect(output.at(-1)).toBe('step: Configured Cloudflare account: Two');
});
