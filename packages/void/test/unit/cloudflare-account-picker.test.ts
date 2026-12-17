import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { CANCEL_SYMBOL } from '@voidzero-dev/vite-plus-prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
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

beforeEach(async () => {
  vi.clearAllMocks();
  root = await mkdtemp(join(tmpdir(), 'void-cf-account-picker-'));
  for (const name of [
    'CLOUDFLARE_ACCOUNT_ID',
    'CF_ACCOUNT_ID',
    'CLOUDFLARE_API_TOKEN',
    'CF_API_TOKEN',
    'CLOUDFLARE_API_KEY',
    'CF_API_KEY',
    'CLOUDFLARE_EMAIL',
    'CF_EMAIL',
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

afterEach(async () => {
  for (const { stream, descriptor } of terminals) {
    if (descriptor) {
      Object.defineProperty(stream, 'isTTY', descriptor);
    } else {
      delete (stream as { isTTY?: boolean }).isTTY;
    }
  }
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe.each([
  ['void deploy', deploy, 'Cloudflare account selection was cancelled.'],
  [
    'void connect',
    () => connectCloudflare(root, true),
    'connect: Cloudflare account selection was cancelled.',
  ],
])('%s', (_, choose, cancelled) => {
  it('explains where the account list comes from below the picker', async () => {
    await choose();

    expect(output).toEqual([
      'prompt: Choose a Cloudflare account:',
      ...output.slice(1, -2),
      'step: Configured Cloudflare account: Two',
      `info: ${LOGIN_NOTE}`,
    ]);
    expect(output.filter((line) => line.startsWith('info: Only accounts'))).toHaveLength(1);
    expect(await readFile(join(root, 'wrangler.jsonc'), 'utf8')).toContain('"account_id": "two"');
  });

  it('gives the same note when the only account is picked without a prompt', async () => {
    mocks.whoami.mockReturnValue(signedIn([{ id: 'one', name: 'One' }]));

    await choose();

    expect(mocks.select).not.toHaveBeenCalled();
    expect(output.slice(-2)).toEqual([
      'step: Configured Cloudflare account: One',
      `info: ${LOGIN_NOTE}`,
    ]);
  });

  it('names the cf profile that login signs in to', async () => {
    mocks.whoami.mockReturnValue({
      ...signedIn(TWO_ACCOUNTS),
      data: {
        loggedIn: true,
        accounts: TWO_ACCOUNTS,
        authType: 'OAuth Token',
        profile: 'personal',
      },
    });

    await choose();

    expect(output.at(-1)).toBe(
      `info: ${shown('Only accounts the Cloudflare user signed in to the cf profile "personal" can access are available. For another, run `void cloudflare login` in this project as a user who can access it, or in CI set `CLOUDFLARE_ACCOUNT_ID` with a `CLOUDFLARE_API_TOKEN` for it.')}`,
    );
  });

  it('names the API token as what limits the list', async () => {
    vi.stubEnv('CLOUDFLARE_API_TOKEN', 'synthetic-token');
    mocks.whoami.mockReturnValue(signedIn(TWO_ACCOUNTS, 'API Token'));

    await choose();

    expect(output.at(-1)).toBe(
      `info: ${shown('Only accounts `CLOUDFLARE_API_TOKEN` can access are available. For another, use a token that can access it.')}`,
    );
    expect(output.join('\n')).not.toContain('void cloudflare login');
  });

  // cf uses a Global API Key with its email before an API token set in the same shell.
  it.each([['alone'], ['alongside a token']])(
    'treats a Global API Key %s as reaching every account its user can access',
    async (setup) => {
      if (setup !== 'alone') {
        vi.stubEnv('CLOUDFLARE_API_TOKEN', 'synthetic-token');
      }
      vi.stubEnv('CLOUDFLARE_API_KEY', 'synthetic-key');
      vi.stubEnv('CLOUDFLARE_EMAIL', 'developer@example.com');
      mocks.whoami.mockReturnValue(signedIn(TWO_ACCOUNTS, 'Global API Key'));

      await choose();

      expect(output.at(-1)).toBe(
        `info: ${shown('Only accounts the user behind `CLOUDFLARE_API_KEY` can access are available. For another, use a key or token for a user who can access it.')}`,
      );
    },
  );

  it('stops without saving when the prompt is cancelled', async () => {
    mocks.select.mockReturnValue(CANCEL_SYMBOL);

    await expect(choose()).rejects.toThrow(cancelled);
    expect(output.some((line) => line.startsWith('step: Configured'))).toBe(false);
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

it('tells connect how to reach an account the session cannot access', async () => {
  vi.stubEnv('CLOUDFLARE_ACCOUNT_ID', 'three');

  const error = await connectCloudflare(root, true).then(
    () => undefined,
    (failure: unknown) => failure,
  );

  expect(stripVTControlCharacters(String(error))).toBe(
    `Error: connect: The signed-in Cloudflare session cannot access account three. ${LOGIN_NOTE}`,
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
