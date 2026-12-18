import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { parseOperatorArgs } from '../../src/cli/operator-args.ts';
import { OPERATOR_KEYRING_SERVICE, removeOperatorToken } from '../../src/cli/operator-auth.ts';
import { runOperatorCommand } from '../../src/cli/operator-cmd.ts';
import { platformCredentialAccount } from '../../src/cli/platform-registry.ts';

const keychain = vi.hoisted(() => ({
  failure: null as 'read' | 'delete' | 'unavailable' | null,
  passwords: new Map<string, string>(),
}));

vi.mock('@napi-rs/keyring', () => ({
  Entry: class {
    readonly account: string;

    constructor(service: string, account: string) {
      this.account = `${service}:${account}`;
    }

    getPassword() {
      if (keychain.failure === 'read' || keychain.failure === 'unavailable') {
        throw new Error('User interaction is not allowed');
      }
      return keychain.passwords.get(this.account) ?? null;
    }

    deletePassword() {
      if (keychain.failure === 'delete' || keychain.failure === 'unavailable') {
        throw new Error('User interaction is not allowed');
      }
      return keychain.passwords.delete(this.account);
    }
  },
}));

const cli = fileURLToPath(new URL('../../dist/cli/cli.mjs', import.meta.url));
const roots: Array<string> = [];

afterEach(async () => {
  keychain.failure = null;
  keychain.passwords.clear();
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

it('reports an unreadable keychain to `void platform --json` as keychain_unavailable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'void-operator-keychain-'));
  roots.push(root);
  await mkdir(join(root, 'home'));
  // Replace the native keychain binding with one whose store can't be used.
  await writeFile(
    join(root, 'keyring.mjs'),
    `export class Entry {
  getPassword() { throw new Error('Platform secure storage failure: no keychain'); }
}
`,
  );
  const resolve = `export async function resolve(specifier, context, next) {
  return specifier === '@napi-rs/keyring'
    ? { url: ${JSON.stringify(pathToFileURL(join(root, 'keyring.mjs')).href)}, shortCircuit: true }
    : next(specifier, context);
}`;
  await writeFile(
    join(root, 'register.mjs'),
    `import { register } from 'node:module';
register(${JSON.stringify(`data:text/javascript,${encodeURIComponent(resolve)}`)});
`,
  );

  const result = await spawnAsync(
    process.execPath,
    [
      '--import',
      pathToFileURL(join(root, 'register.mjs')).href,
      cli,
      'platform',
      'user',
      'list',
      '--json',
    ],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: join(root, 'home'),
        USERPROFILE: join(root, 'home'),
        VOID_API_URL: 'https://platform.example.test',
        VOID_OPERATOR_TOKEN: '',
        VOID_PLATFORM_REGISTRY_DIR: join(root, 'registry'),
      },
    },
  );

  expect(result.stdout).toBe('');
  expect(JSON.parse(result.stderr)).toEqual({
    error: 'keychain_unavailable',
    message:
      "The system keychain is locked or unavailable, so the operator session can't be read. Unlock or set up a system keychain, or set VOID_OPERATOR_TOKEN with an explicit origin.",
  });
  expect(result.status).toBe(1);
});

describe('void platform auth logout', () => {
  const origin = 'https://platform.example.test';
  const account = `${OPERATOR_KEYRING_SERVICE}:${platformCredentialAccount(origin)}`;

  async function logout(): Promise<string> {
    vi.stubEnv('VOID_API_URL', origin);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await runOperatorCommand(parseOperatorArgs(['auth', 'logout', '--json']));
    return log.mock.calls.map((call) => call.join(' ')).join('\n');
  }

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('succeeds for a VOID_OPERATOR_TOKEN session when the keychain is unavailable', async () => {
    vi.stubEnv('VOID_OPERATOR_TOKEN', 'operator-token');
    keychain.failure = 'unavailable';
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    expect(JSON.parse(await logout())).toEqual({
      message: 'Operator session revoked. Unset VOID_OPERATOR_TOKEN in your shell.',
      ok: true,
      origin,
    });
    expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join('')).toMatch(
      /^Could not check the system keychain for a saved operator session for https:\/\/platform\.example\.test: keychain: The system keychain is locked or unavailable/,
    );
  });

  it('reports a revoked saved session that the keychain could not remove', async () => {
    keychain.passwords.set(account, 'operator-token');
    keychain.failure = 'delete';
    await expect(logout()).rejects.toThrow(
      expect.objectContaining({
        cause: expect.objectContaining({
          message:
            'keychain: The system keychain is locked or unavailable (User interaction is not allowed). Unlock it, or set one up, and try again.',
        }),
        code: 'keychain_unavailable',
        message:
          'The operator session was revoked, but its local keychain entry could not be removed.',
      }),
    );
    expect(keychain.passwords.get(account)).toBe('operator-token');
  });
});

it('removes a saved operator session, and accepts one that is already gone', () => {
  const origin = 'https://platform.example.test';
  const account = `${OPERATOR_KEYRING_SERVICE}:${platformCredentialAccount(origin)}`;
  keychain.passwords.set(account, 'operator-token');

  removeOperatorToken(origin);
  removeOperatorToken(origin);

  expect(keychain.passwords.size).toBe(0);
});
