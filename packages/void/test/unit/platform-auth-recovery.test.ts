import { createHmac } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { platformAuthenticationRecoveryMessage } from '@void/platform';
import type { PlatformAuthenticationRecovery } from '@void/platform';
import { PlatformKey } from '@void/platform/platform-key';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { encryptCredential } from '../../src/cli/platform-auth-recovery-core.ts';
import type { Connection } from '../../src/cli/platform-auth-recovery-core.ts';
import { runPlatformAuthRecovery } from '../../src/cli/platform-auth-recovery.ts';
import { parsePlatformConfigArgs } from '../../src/cli/platform-config-args.ts';

const ROOT_KEY = 'installation-root-key';
const KEYS_JSON = JSON.stringify({ v1: Buffer.alloc(32, 7).toString('base64') });
const manifest = {
  id: 'installation-1',
  account: { id: 'account-1' },
  deployment: { installationSlug: 'void' },
  endpoints: { apiUrl: 'https://api.example.com' },
  ownershipNonce: 'nonce',
};

type RecordedQuery = { sql: string; params: ReadonlyArray<unknown> };
const state = vi.hoisted(() => ({ queries: [] as Array<RecordedQuery> }));

vi.mock('../../src/cli/auth.ts', () => ({ openBrowser: vi.fn() }));
vi.mock('../../src/cli/operator-auth.ts', () => ({ resolveOperatorOrigin: vi.fn() }));
vi.mock('../../src/cli/platform-auth.ts', () => ({
  platformOperatorCredentialLabel: () => 'test credential',
  resolvePlatformCloudflareCredential: async () => ({ token: 'cloudflare-token' }),
}));
vi.mock('../../src/cli/platform-cloudflare.ts', () => ({ PlatformCloudflareClient: class {} }));
vi.mock('../../src/cli/platform-installer.ts', () => ({
  acquirePlatformDatabaseLifecycleLockConnection: async () =>
    Object.assign(async () => {}, { authoritativeManifest: undefined }),
}));
vi.mock('../../src/cli/platform-installer-database.ts', () => ({
  createPlatformDatabasePool: async () => ({
    connect: async () => fakeDatabase,
    end: async () => {},
  }),
}));
vi.mock('../../src/cli/platform-lifecycle.ts', () => ({
  resolvePlatformInstallDatabaseUrl: () => 'postgres://platform.test/void',
}));
vi.mock('../../src/cli/platform-management.ts', () => ({
  selectAuthoritativePlatformManifest: (value: unknown) => value,
  verifyPlatformInstallationOwnership: async () => {},
}));
vi.mock('../../src/cli/platform-registry.ts', () => ({
  acquirePlatformLifecycleLock: () => () => {},
  readInstallationRecoverySecrets: () => ({
    jwtSecret: ROOT_KEY,
    projectSecretKeysJson: KEYS_JSON,
    projectSecretActiveKeyVersion: 'v1',
  }),
  resolveInstallationManifest: () => manifest,
}));

const connection: Connection = {
  id: 'github',
  kind: 'github',
  revision: 1,
  generation: 1,
  configuration: {
    id: 'github',
    kind: 'github',
    label: 'GitHub',
    clientId: 'github-client',
    allowedDomains: [],
    requiredGroups: [],
  },
  secret: encryptCredential(KEYS_JSON, 'v1', manifest.id, 'github', 1, 'github-secret'),
};

// Answers the recovery command's reads. The login test reports an identity other than the expected
// one, so the command stops after writing the signed recovery and before changing any login.
const fakeDatabase = {
  async query(sql: string, params: ReadonlyArray<unknown> = []) {
    state.queries.push({ sql, params });
    if (sql.includes('FROM platform_login_connections c JOIN platform_login_revisions r')) {
      return { rows: [connection] };
    }
    if (sql.startsWith('SELECT id FROM users')) {
      return { rows: [{ id: 'admin-1' }] };
    }
    if (sql.startsWith('SELECT issuer,subject,login FROM platform_login_tests')) {
      return { rows: [{ issuer: 'https://github.com', subject: 'someone-else', login: 'other' }] };
    }
    return { rows: [] };
  },
  release() {},
};

let directory: string;

beforeEach(async () => {
  state.queries = [];
  directory = await mkdtemp(join(tmpdir(), 'void-auth-recovery-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { force: true, recursive: true });
});

function recordedRecovery(): PlatformAuthenticationRecovery {
  const attempt = state.queries.find((query) =>
    query.sql.startsWith('INSERT INTO platform_auth_attempts'),
  );
  return (JSON.parse(String(attempt?.params[5])) as { recovery: PlatformAuthenticationRecovery })
    .recovery;
}

describe('void platform config auth recover', () => {
  it('signs the recovery with the auth-recovery key derived from the root', async () => {
    const file = join(directory, 'recovery.json');
    await writeFile(
      file,
      JSON.stringify({
        administratorUserId: 'admin-1',
        expectedIdentity: { issuer: 'https://github.com', subject: '12345' },
      }),
    );

    await expect(
      runPlatformAuthRecovery(
        parsePlatformConfigArgs([
          'auth',
          'recover',
          'github',
          '--installation',
          manifest.id,
          '--file',
          file,
          '--yes',
        ]),
      ),
    ).rejects.toThrow('does not match expectedIdentity');

    const { signature, ...unsigned } = recordedRecovery();
    const message = platformAuthenticationRecoveryMessage(unsigned);
    expect(unsigned).toMatchObject({
      installationId: manifest.id,
      administratorUserId: 'admin-1',
      connectionId: 'github',
    });
    expect(await PlatformKey.verify(ROOT_KEY, 'auth-recovery', message, signature)).toBe(true);
    expect(signature).not.toBe(createHmac('sha256', ROOT_KEY).update(message).digest('base64url'));
  });
});
