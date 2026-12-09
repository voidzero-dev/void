import { describe, expect, it } from 'vite-plus/test';
import {
  extractAccessPublicDestinations,
  formatManualPublicPathOverrideInstructions,
  isAccessPublicPathOverridesPreviewEnabled,
  parsePlatformAppAccessSetup,
  platformHealthPublicDestination,
  platformInstallerHealthAccessAppName,
  sameAccessPublicDestinations,
  verifyExternalHealthPublicPathOverride,
} from '../../src/index.ts';

describe('access public path overrides', () => {
  it('gates preview behavior strictly on VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES=1', () => {
    expect(isAccessPublicPathOverridesPreviewEnabled({})).toBe(false);
    expect(
      isAccessPublicPathOverridesPreviewEnabled({
        VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES: 'true',
      }),
    ).toBe(false);
    expect(
      isAccessPublicPathOverridesPreviewEnabled({
        VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES: '0',
      }),
    ).toBe(false);
    expect(
      isAccessPublicPathOverridesPreviewEnabled({
        VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES: '1',
      }),
    ).toBe(true);
  });

  it('builds exact-host /health destinations and rejects wildcards or paths', () => {
    expect(platformHealthPublicDestination('void-platform-health.apps.example.com')).toEqual({
      type: 'public',
      uri: 'void-platform-health.apps.example.com',
      overrides: [{ behavior: 'public', path_pattern: '/health' }],
    });
    expect(() => platformHealthPublicDestination('*.apps.example.com')).toThrow();
    expect(() =>
      platformHealthPublicDestination('void-platform-health.apps.example.com/health'),
    ).toThrow();
    expect(() =>
      platformHealthPublicDestination('https://void-platform-health.apps.example.com'),
    ).toThrow();
  });

  it('detects missing, silently stripped, or widened overrides in strict comparison', () => {
    const expected = [
      { type: 'public' as const, uri: '*.apps.example.com' },
      platformHealthPublicDestination('void-platform-health.apps.example.com'),
    ];
    expect(
      sameAccessPublicDestinations(
        {
          domain: '*.apps.example.com',
          destinations: [
            { type: 'public', uri: '*.apps.example.com' },
            {
              type: 'public',
              uri: 'void-platform-health.apps.example.com',
              overrides: [{ behavior: 'public', path_pattern: '/health' }],
            },
          ],
        },
        expected,
      ),
    ).toBe(true);
    // Silently stripped override on read-back must fail.
    expect(
      sameAccessPublicDestinations(
        {
          domain: '*.apps.example.com',
          destinations: [
            { type: 'public', uri: '*.apps.example.com' },
            { type: 'public', uri: 'void-platform-health.apps.example.com' },
          ],
        },
        expected,
      ),
    ).toBe(false);
    // Wildcard destination carrying an override must fail.
    expect(
      sameAccessPublicDestinations(
        {
          domain: '*.apps.example.com',
          destinations: [
            {
              type: 'public',
              uri: '*.apps.example.com',
              overrides: [{ behavior: 'public', path_pattern: '/health' }],
            },
            {
              type: 'public',
              uri: 'void-platform-health.apps.example.com',
              overrides: [{ behavior: 'public', path_pattern: '/health' }],
            },
          ],
        },
        expected,
      ),
    ).toBe(false);
    // Widened path pattern must fail.
    expect(
      sameAccessPublicDestinations(
        {
          domain: '*.apps.example.com',
          destinations: [
            { type: 'public', uri: '*.apps.example.com' },
            {
              type: 'public',
              uri: 'void-platform-health.apps.example.com',
              overrides: [{ behavior: 'public', path_pattern: '/health*' }],
            },
          ],
        },
        expected,
      ),
    ).toBe(false);
  });

  it('verifies external covering apps without adopting unrelated exact destinations', () => {
    const healthHost = 'void-platform-health.apps.example.com';
    expect(
      verifyExternalHealthPublicPathOverride(
        {
          type: 'self_hosted',
          destinations: [
            { type: 'public', uri: '*.apps.example.com' },
            {
              type: 'public',
              uri: 'status.example.com',
              overrides: [{ behavior: 'public', path_pattern: '/ping' }],
            },
            {
              type: 'public',
              uri: healthHost,
              overrides: [{ behavior: 'public', path_pattern: '/health' }],
            },
          ],
        },
        healthHost,
      ),
    ).toBeNull();
    expect(
      verifyExternalHealthPublicPathOverride(
        {
          type: 'self_hosted',
          destinations: [
            {
              type: 'public',
              uri: '*.apps.example.com',
              overrides: [{ behavior: 'public', path_pattern: '/health' }],
            },
            {
              type: 'public',
              uri: healthHost,
              overrides: [{ behavior: 'public', path_pattern: '/health' }],
            },
          ],
        },
        healthHost,
      ),
    ).toContain('wildcard destination');
    expect(
      verifyExternalHealthPublicPathOverride(
        {
          type: 'self_hosted',
          destinations: [{ type: 'public', uri: healthHost }],
        },
        healthHost,
      ),
    ).toContain('only exact /health');
    // Case-insensitive exact match succeeds.
    expect(
      verifyExternalHealthPublicPathOverride(
        {
          type: 'self_hosted',
          destinations: [
            {
              type: 'public',
              uri: healthHost.toUpperCase(),
              overrides: [{ behavior: 'public', path_pattern: '/health' }],
            },
          ],
        },
        healthHost,
      ),
    ).toBeNull();
    // Duplicate exact destinations must be rejected rather than silently deduplicated.
    expect(
      verifyExternalHealthPublicPathOverride(
        {
          type: 'self_hosted',
          destinations: [
            {
              type: 'public',
              uri: healthHost,
              overrides: [{ behavior: 'public', path_pattern: '/health' }],
            },
            { type: 'public', uri: healthHost },
          ],
        },
        healthHost,
      ),
    ).toContain('duplicate destinations');
    // Path-scoped destination with overrides on the health host must be rejected.
    expect(
      verifyExternalHealthPublicPathOverride(
        {
          type: 'self_hosted',
          destinations: [
            {
              type: 'public',
              uri: `${healthHost}/*`,
              overrides: [{ behavior: 'public', path_pattern: '/health' }],
            },
            {
              type: 'public',
              uri: healthHost,
              overrides: [{ behavior: 'public', path_pattern: '/health' }],
            },
          ],
        },
        healthHost,
      ),
    ).toContain('not path destination');
  });

  it('extracts domain fallback alongside destinations and formats manual instructions', () => {
    expect(extractAccessPublicDestinations({ domain: 'a.example.com' })).toEqual([
      { uri: 'a.example.com', overrides: [] },
    ]);
    const instructions = formatManualPublicPathOverrideInstructions(
      'void-platform-health.apps.example.com',
      { accountName: 'Acme', resumeCommand: 'void platform install --resume --name p1' },
    );
    expect(instructions).toContain('Manage public paths');
    expect(instructions).toContain('void-platform-health.apps.example.com');
    expect(instructions).toContain('Keep account-wide Default-Deny enabled');
    expect(instructions).not.toContain('Bypass');
  });

  it('derives deterministic installer health Access app names bound to installationId, ownershipNonce, and destination', async () => {
    const first = await platformInstallerHealthAccessAppName({
      installationId: 'team-installation',
      ownershipNonce: 'a'.repeat(43),
      destination: 'void-platform-health.apps.example.com/health',
    });
    const same = await platformInstallerHealthAccessAppName({
      installationId: 'team-installation',
      ownershipNonce: 'a'.repeat(43),
      destination: 'void-platform-health.apps.example.com/health',
    });
    const differentNonce = await platformInstallerHealthAccessAppName({
      installationId: 'team-installation',
      ownershipNonce: 'b'.repeat(43),
      destination: 'void-platform-health.apps.example.com/health',
    });
    expect(first).toBe(same);
    expect(first).toMatch(/^void-team-installation-health-dispatch-[0-9a-f]{12}-[0-9a-f]{16}$/);
    expect(first).not.toBe(differentNonce);
  });

  it('validates protectedProjectsOnly and healthAccessMode on PlatformAppAccessSetup', () => {
    expect(
      parsePlatformAppAccessSetup({
        version: 1,
        accountId: 'acc-1',
        mode: 'protected',
        managed: true,
        apiToken: 'tok',
        identityProviderIds: ['idp-1'],
        policyIds: ['pol-1'],
        protectedProjectsOnly: true,
        healthAccessMode: 'public-path-override',
      }),
    ).toMatchObject({
      protectedProjectsOnly: true,
      healthAccessMode: 'public-path-override',
    });
    expect(() =>
      parsePlatformAppAccessSetup({
        version: 1,
        accountId: 'acc-1',
        mode: 'public',
        managed: true,
        apiToken: 'tok',
        identityProviderIds: [],
        policyIds: [],
        protectedProjectsOnly: true,
      }),
    ).toThrow('Protected-projects-only requires protected app access');
  });
});
