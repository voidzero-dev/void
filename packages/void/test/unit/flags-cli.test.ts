import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { flagSubcommands, parseFlagArgs, splitFlagPromptArgs } from '../../src/cli/flags-args.ts';
import { runFlagCommand } from '../../src/cli/flags.ts';
import { getHelpPath, hasHelpPage } from '../../src/cli/help.ts';
import {
  isPlatformDiscoveryRequest,
  platformDiscoveryResponse,
} from '../helpers/platform-discovery.ts';

const { getApiUrl, getToken, runWrangler, printSuccess } = vi.hoisted(() => ({
  getApiUrl: vi.fn(),
  getToken: vi.fn(),
  runWrangler: vi.fn(),
  printSuccess: vi.fn(),
}));
vi.mock('../../src/cli/auth.ts', () => ({ getApiUrl, getToken }));
vi.mock('../../src/cli/cf-access.ts', async (original) => ({
  ...(await original<typeof import('../../src/cli/cf-access.ts')>()),
  ensurePlatformAccessToken: vi.fn(),
}));
vi.mock('../../src/cli/cloudflare-operations.ts', async (original) => ({
  ...(await original<typeof import('../../src/cli/cloudflare-operations.ts')>()),
  resolveCloudflareOperationContext: () => ({
    accountId: 'account',
    configPath: '/pinned/wrangler.json',
    runWrangler,
  }),
}));
vi.mock('../../src/cli/output.ts', async (original) => ({
  ...(await original<typeof import('../../src/cli/output.ts')>()),
  printSuccess,
}));

const apiUrl = 'https://platform.example.test';
const input = { key: 'checkout', value: false };
let root: string;

beforeEach(async () => {
  vi.resetAllMocks();
  root = await mkdtemp(join(tmpdir(), 'void-flags-cli-'));
  await mkdir(join(root, '.void'));
  getApiUrl.mockReturnValue(apiUrl);
  getToken.mockReturnValue('fixture');
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

async function destination(data: Record<string, string>): Promise<void> {
  await writeFile(join(root, '.void/project.json'), JSON.stringify(data));
}

it.each([
  [],
  ['get', 'checkout', 'true'],
  ['set'],
  ['set', 'checkout'],
  ['set', 'x.y', 'true'],
  ['set', 'checkout', 'null'],
  ['set', 'checkout', '{broken'],
  ['set', 'checkout', 'true', '--project'],
  ['set', 'checkout true'],
])('rejects invalid flags arguments %j', (...args) => {
  expect(() => parseFlagArgs(args)).toThrow(/void flags set|flags: Expected/);
});

it('accepts exact Boolean arguments and exposes command help and a picker entry', () => {
  expect(parseFlagArgs(['set', 'checkout', 'false'])).toEqual(input);
  expect(parseFlagArgs(['set', 'checkout', 'true'])).toEqual({ ...input, value: true });
  expect(flagSubcommands).toMatchObject([{ name: 'set', arg: '<key> <value>' }]);
  const help = getHelpPath(['flags', 'set', '--help']);
  expect(help).toEqual(['flags', 'set']);
  expect(hasHelpPage(help!)).toBe(true);
  for (const key of ['-h', '--help']) {
    expect(getHelpPath(['flags', 'set', key, 'false'])).toBeNull();
    expect(getHelpPath(['flags', 'set', key, 'false', '--replace-definition'])).toBeNull();
    expect(parseFlagArgs(['set', key, 'false'])).toEqual({ key, value: false });
  }
});

it('preserves spaces within prompted flag values', () => {
  expect(parseFlagArgs(['set', ...splitFlagPromptArgs('banner  Hello  world')])).toEqual({
    key: 'banner',
    value: 'Hello  world',
  });
  expect(parseFlagArgs(['set', ...splitFlagPromptArgs('layout { "label": "my layout" }')])).toEqual(
    {
      key: 'layout',
      value: { label: 'my layout' },
    },
  );
  expect(() => parseFlagArgs(['set', ...splitFlagPromptArgs('banner ')])).toThrow();
});

it.each([undefined, 'none', 'void'])(
  'requires a configured target or link (%s)',
  async (platform) => {
    if (platform !== undefined) {
      await destination({ platform });
    }
    await expect(runFlagCommand(root, input)).rejects.toThrow(/void init|void project link/);
    expect(getToken).not.toHaveBeenCalled();
    expect(printSuccess).not.toHaveBeenCalled();
  },
);

it('requires the saved managed link to match the selected origin', async () => {
  await destination({
    platform: 'void',
    platformUrl: 'https://other.example.test',
    projectId: 'proj',
    slug: 'app',
  });
  await expect(runFlagCommand(root, input)).rejects.toThrow(/void project link/);
  expect(getToken).not.toHaveBeenCalled();
});

it.each([200, 403, 502])(
  'uses configure access and confirms the managed update (%i)',
  async (status) => {
    await destination({
      platform: 'void',
      platformUrl: apiUrl,
      projectId: 'proj_test',
      slug: 'app',
    });
    const fetch = vi.fn(async (url: string) => {
      if (isPlatformDiscoveryRequest(url)) {
        return platformDiscoveryResponse(url);
      }
      return Response.json(
        status === 200
          ? { ok: true, ...input }
          : { error: status === 403 ? 'forbidden' : 'update rejected' },
        { status },
      );
    });
    vi.stubGlobal('fetch', fetch);
    if (status === 200) {
      await runFlagCommand(root, input);
      expect(printSuccess).toHaveBeenCalledWith('Set checkout to false.');
    } else {
      await expect(runFlagCommand(root, input)).rejects.toThrow(
        status === 403 ? /requires collaborator/ : /update rejected/,
      );
      expect(printSuccess).not.toHaveBeenCalled();
    }
    expect(fetch).toHaveBeenCalledWith(
      apiUrl + '/projects/proj_test/flags/checkout',
      expect.objectContaining({
        method: 'PUT',
        body: '{"value":false}',
      }),
    );
  },
);

it('sets the pinned direct flag and reports success only after the operation succeeds', async () => {
  await destination({
    platform: 'cloudflare',
    platformUrl: apiUrl,
    projectId: 'retained',
    slug: 'app',
  });
  await writeFile(
    join(root, 'void.json'),
    JSON.stringify({
      cloudflare: { flagship: [{ binding: 'FLAGS', app_id: 'app-pinned' }] },
    }),
  );
  runWrangler.mockResolvedValueOnce({ status: 1, stderr: 'provider failed' });
  await expect(runFlagCommand(root, input)).rejects.toThrow('provider failed');
  expect(printSuccess).not.toHaveBeenCalled();
  runWrangler.mockResolvedValueOnce({ status: 0, stderr: '' });
  await runFlagCommand(root, parseFlagArgs(['set', input.key, 'false', '--replace-definition']));
  expect(runWrangler).toHaveBeenLastCalledWith(
    {
      type: 'flagship.flag.set',
      configPath: '/pinned/wrangler.json',
      appId: 'app-pinned',
      ...input,
      replaceDefinition: true,
    },
    expect.objectContaining({ capture: true }),
  );
  expect(getToken).not.toHaveBeenCalled();
  expect(printSuccess).toHaveBeenCalledExactlyOnceWith('Set checkout to false.');
});

it.each([
  ['dark', 'dark'],
  ['"true"', 'true'],
  ['"123"', '123'],
  ['42', 42],
  ['-2.7', -2.7],
  ['{"rows":3,"tags":[null,"new"]}', { rows: 3, tags: [null, 'new'] }],
  ['["one",2]', ['one', 2]],
])('accepts typed value %s', (text, value) => {
  expect(parseFlagArgs(['set', 'layout', String(text)])).toEqual({ key: 'layout', value });
});

it('confirms a JSON default returned by the managed platform independent of object key order', async () => {
  await destination({ platform: 'void', platformUrl: apiUrl, projectId: 'proj_test', slug: 'app' });
  const fetch = vi.fn(async (url: string) =>
    isPlatformDiscoveryRequest(url)
      ? platformDiscoveryResponse(url)
      : Response.json({ ok: true, key: 'layout', value: { b: 2, a: 1 } }),
  );
  vi.stubGlobal('fetch', fetch);
  await runFlagCommand(
    root,
    parseFlagArgs(['set', 'layout', '{"a":1,"b":2}', '--replace-definition']),
  );
  expect(fetch).toHaveBeenCalledWith(
    apiUrl + '/projects/proj_test/flags/layout',
    expect.objectContaining({
      method: 'PUT',
      body: '{"value":{"a":1,"b":2},"replaceDefinition":true}',
    }),
  );
  expect(printSuccess).toHaveBeenCalledWith('Set layout to {"a":1,"b":2}.');
});
