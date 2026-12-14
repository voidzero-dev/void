import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { Buffer } from '../../src/cli/node-buffer.ts';

const origin = 'https://api.example.test';
const token = `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.sig`;

const state = vi.hoisted(() => ({
  unavailable: false,
  writes: [] as Array<string>,
}));

vi.mock('@napi-rs/keyring', () => ({
  Entry: class {
    getPassword() {
      if (state.unavailable) {
        throw new Error('Platform secure storage failure: no keychain');
      }
      return null;
    }

    setPassword(password: string) {
      if (state.unavailable) {
        throw new Error('Platform secure storage failure: no keychain');
      }
      state.writes.push(password);
    }
  },
}));

// `cloudflared access token` prints a fresh Access token.
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawnSync: vi.fn(() => ({ error: undefined, status: 0, stdout: `${token}\n`, stderr: '' })),
}));

beforeEach(() => {
  state.unavailable = false;
  state.writes = [];
  vi.resetModules();
});

afterEach(() => {
  delete process.env.VOID_ACCESS_CREDENTIALS;
});

describe('Cloudflare Access tokens without a keychain', () => {
  it('signs in and keeps the token in memory', async () => {
    state.unavailable = true;
    const { ensurePlatformAccessToken } = await import('../../src/cli/cf-access.ts');

    ensurePlatformAccessToken(origin, false, true);

    expect(JSON.parse(process.env.VOID_ACCESS_CREDENTIALS ?? '{}')).toEqual({
      [origin]: { CF_ACCESS_TOKEN: token },
    });
    expect(state.writes).toEqual([]);
  });

  it('saves the token when the keychain has no entry', async () => {
    const { ensurePlatformAccessToken } = await import('../../src/cli/cf-access.ts');

    ensurePlatformAccessToken(origin, false, true);

    expect(state.writes).toEqual([token]);
  });
});
