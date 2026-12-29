import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {
  createPlatformDeploymentManifest,
  createPlatformInstallationManifest,
} from '@void/platform';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { log, select } from '../../src/cli/interactive-prompts.ts';
import { parsePlatformArgs } from '../../src/cli/platform-argv.ts';
import { discoverPlatform, runPlatformCommand } from '../../src/cli/platform-cmd.ts';
import {
  acquirePlatformLifecycleLock,
  findPlatformConnections,
  getActivePlatformConnection,
  listInstallationManifests,
  savePlatformConnection,
  writeInstallationManifest,
} from '../../src/cli/platform-registry.ts';

vi.mock('../../src/cli/interactive-prompts.ts', async (original) => ({
  ...(await original<typeof import('../../src/cli/interactive-prompts.ts')>()),
  select: vi.fn(),
}));

const document = {
  apiUrl: 'https://api.example.com',
  applicationDomain: 'apps.example.com',
  authenticationProviders: ['github'],
  capabilities: {
    ai: true,
    customDomains: false,
    email: false,
    githubActions: false,
    githubOAuth: true,
    googleOAuth: false,
    managedBuilds: false,
    sandbox: false,
  },
  displayName: 'Example',
  installationId: 'example-a1b2c3d4',
  platformVersion: '1.0.0',
  proxyUrl: 'https://proxy.example.com',
  schemaVersion: 1,
};

describe('void platform status features', () => {
  let directory: string;
  let lines: Array<string>;

  /** What discovery answers; the capabilities it names replace those of an old platform. */
  function servePlatform(capabilities: Record<string, boolean> = {}): void {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ ...document, capabilities: { ...document.capabilities, ...capabilities } }),
      ),
    );
  }

  function connect(
    apiUrl: string = document.apiUrl,
    displayName: string = document.displayName,
    installationId: string | null = document.installationId,
  ) {
    savePlatformConnection({
      accountId: null,
      apiUrl,
      applicationDomain: document.applicationDomain,
      displayName,
      installationId,
      kind: 'connected',
      proxyUrl: document.proxyUrl,
    });
  }

  function saveInstallation(apiUrl: string | null): void {
    const manifest = createPlatformInstallationManifest({
      account: { id: 'account', name: 'Account' },
      createdAt: '2026-10-06T00:00:00.000Z',
      deployment: createPlatformDeploymentManifest({
        application: { baseDomain: document.applicationDomain, zoneName: 'example.com' },
        displayName: document.displayName,
        installationSlug: 'example',
      }),
      id: document.installationId,
      ownershipNonce: '0123456789abcdef0123456789abcdef',
      platformVersion: '1.0.0',
    });
    writeInstallationManifest({
      ...manifest,
      endpoints: { apiUrl, dashboardUrl: null, proxyUrl: null },
    });
  }

  const status = async (...args: Array<string>) =>
    runPlatformCommand('.', parsePlatformArgs(['status', ...args]));
  const json = () => JSON.parse(lines.join('\n')) as Record<string, unknown>;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'void-status-features-'));
    vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', directory);
    lines = [];
    vi.spyOn(console, 'log').mockImplementation((line) => {
      lines.push(stripVTControlCharacters(String(line)));
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  it('says what to run after a rollback was killed while it waited for deployments', async () => {
    saveInstallation(document.apiUrl);
    const [saved] = listInstallationManifests();
    const updatedAt = '2026-10-06T00:00:00.000Z';
    writeInstallationManifest({
      ...saved,
      status: 'provisioning',
      operation: {
        id: 'operation',
        action: 'upgrade',
        fromVersion: '0.9.0',
        toVersion: '1.0.0',
        phase: 'complete',
        startedAt: updatedAt,
        updatedAt,
      },
    });
    connect();
    servePlatform();
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});

    await status();
    expect(warn.mock.calls).toEqual([
      [
        'A rollback stopped while it waited for deployments, so new deployments fail. Run `void platform repair example-a1b2c3d4`.',
      ],
    ]);

    // The rollback still runs in another terminal.
    warn.mockClear();
    const release = acquirePlatformLifecycleLock('account', 'example');
    await status();
    release();
    expect(warn).not.toHaveBeenCalled();
  });

  it('says unknown, not off, for features the platform is older than', async () => {
    connect();
    servePlatform({ sandbox: true, images: false });

    await status();

    const features = lines.slice(lines.findIndex((line) => line.startsWith('Features')));
    expect(features).toEqual([
      'Features   AI                      on',
      '           Custom domains          off',
      '           Email                   off',
      '           GitHub Actions          off',
      '           Managed builds          off',
      '           Sandboxes               on',
      '           Security audits         unknown',
      '           Feature flags           unknown',
      '           Images                  off',
      '           Artifacts               unknown',
      '           AI Search               unknown',
      '           Analytics Engine        unknown',
      '           Media Transformations   unknown',
      '           Web Search              unknown',
      '           Dynamic Workers         unknown',
      '           Vectorize               unknown',
      '           Basin Pipelines         unknown',
    ]);

    lines = [];
    await status('--json');
    expect(json()).toMatchObject({
      traffic: 'live',
      apiUrl: document.apiUrl,
      installationId: document.installationId,
      version: '1.0.0',
      features: { ai: true, sandbox: true, images: false, aiSearch: null, pipelines: null },
    });
    // Sign-in methods aren't features an app can use.
    expect(json().features).not.toHaveProperty('githubOAuth');
  });

  it('says that Web Search is off while AI, which it is a part of, is off', async () => {
    connect();
    servePlatform({ ai: false, webSearch: true });
    await status('--json');
    expect(json()).toMatchObject({ features: { ai: false, webSearch: false } });
  });

  it('prints only JSON for an administrator, also when nobody can answer', async () => {
    saveInstallation(document.apiUrl);
    servePlatform({ aiSearch: true });
    await status(document.installationId, '--json');
    expect(json()).toMatchObject({ features: { aiSearch: true } });

    lines = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ error: 'Platform disabled' }, { status: 503 })),
    );
    await status(document.installationId, '--json');
    expect(json()).toMatchObject({ traffic: 'disabled', features: null });

    lines = [];
    saveInstallation(null);
    await status(document.installationId, '--json');
    expect(json()).toMatchObject({ traffic: 'unknown', apiUrl: null, features: null });

    lines = [];
    await expect(status(document.installationId, '--check', '--json')).rejects.toThrow(
      'Use either --check or --json.',
    );
    expect(lines).toEqual([]);
  });

  /** Saves Example, with its installation records, and then Other, which becomes the default. */
  function connectBoth(): void {
    saveInstallation(document.apiUrl);
    connect();
    connect('https://other.example.com', 'Other', null);
  }

  it.each([
    ['its slug', () => 'example'],
    ['its name', () => 'Example'],
    ['its installation id', () => document.installationId],
    ['its saved id', () => findPlatformConnections(document.apiUrl)[0].id],
    ['its URL', () => document.apiUrl],
  ])('leaves the default platform alone when it checks another by %s', async (_label, selector) => {
    connectBoth();
    const saved = await readFile(join(directory, 'registry.json'), 'utf8');

    servePlatform();
    await status(selector());
    expect(lines).toContain(`API: ${document.apiUrl}`);
    expect(await readFile(join(directory, 'registry.json'), 'utf8')).toBe(saved);

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
    await expect(status(selector())).rejects.toThrow('fetch failed');
    expect(await readFile(join(directory, 'registry.json'), 'utf8')).toBe(saved);

    await runPlatformCommand('.', parsePlatformArgs(['use', selector()]));
    expect(getActivePlatformConnection()?.apiUrl).toBe(document.apiUrl);
  });

  it('leaves the default platform alone when another is picked', async () => {
    connectBoth();
    vi.stubGlobal('process', Object.create(process, { stdin: { value: { isTTY: true } } }));
    const [{ id }] = findPlatformConnections(document.apiUrl);
    vi.mocked(select).mockResolvedValue(id);

    servePlatform();
    await status();
    expect(lines).toContain(`API: ${document.apiUrl}`);
    expect(getActivePlatformConnection()?.displayName).toBe('Other');

    await runPlatformCommand('.', parsePlatformArgs(['use']));
    expect(getActivePlatformConnection()?.displayName).toBe('Example');
  });

  it('checks the only saved platform while another process holds the registry', async () => {
    connect();
    servePlatform();
    const saved = await readFile(join(directory, 'registry.json'), 'utf8');
    await writeFile(join(directory, '.registry.lock'), JSON.stringify({ pid: process.pid }));
    await chmod(directory, 0o500);
    try {
      await status();
      expect(lines).toContain(`API: ${document.apiUrl}`);
      expect(await readFile(join(directory, 'registry.json'), 'utf8')).toBe(saved);
    } finally {
      await chmod(directory, 0o700);
    }
  });

  it('asks for a platform instead of opening the picker on the JSON output', async () => {
    connect();
    connect('https://other.example.com', 'Other');
    vi.stubGlobal('process', Object.create(process, { stdin: { value: { isTTY: true } } }));
    await expect(status('--json')).rejects.toThrow('Multiple platforms are configured');

    servePlatform();
    await status(document.apiUrl, '--json');
    expect(json()).toMatchObject({ displayName: 'Example' });
  });
});

describe('platform discovery', () => {
  it('groups the current platform first and explains how to select another platform', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'void-list-'));
    vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', directory);
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      savePlatformConnection({
        accountId: null,
        apiUrl: document.apiUrl,
        applicationDomain: document.applicationDomain,
        displayName: document.displayName,
        installationId: document.installationId,
        kind: 'installed',
        proxyUrl: document.proxyUrl,
      });
      writeInstallationManifest(
        createPlatformInstallationManifest({
          account: { id: 'account', name: 'Account' },
          createdAt: '2026-10-06T00:00:00.000Z',
          deployment: createPlatformDeploymentManifest({
            application: { baseDomain: document.applicationDomain, zoneName: 'example.com' },
            displayName: document.displayName,
            installationSlug: 'example',
          }),
          id: document.installationId,
          ownershipNonce: '0123456789abcdef0123456789abcdef',
          platformVersion: '1.0.0',
        }),
      );
      savePlatformConnection({
        accountId: null,
        apiUrl: 'https://hosted.example.com',
        applicationDomain: 'hosted.example.com',
        displayName: 'Hosted',
        installationId: null,
        kind: 'connected',
        proxyUrl: 'https://proxy.hosted.example.com',
      });

      await runPlatformCommand('.', { subcommand: 'list' });

      expect(output.mock.calls.map(([line]) => stripVTControlCharacters(String(line)))).toEqual([
        'Currently selected platform:',
        '  Hosted',
        '    https://hosted.example.com',
        '    apps: *.hosted.example.com',
        '',
        'Other platforms:',
        '  Example (example)',
        `    ${document.apiUrl}`,
        `    apps: *.${document.applicationDomain}`,
        '',
        'run `void platform use <id>` to select one',
      ]);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('shows saved lifecycle progress when live discovery is blocked by maintenance', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'void-status-'));
    vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', directory);
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('Platform disabled', { status: 503 })),
    );
    try {
      const timestamp = '2026-10-05T00:00:00.000Z';
      const manifest = createPlatformInstallationManifest({
        account: { id: 'account', name: 'Account' },
        createdAt: timestamp,
        deployment: createPlatformDeploymentManifest({
          application: { baseDomain: 'apps.example.com', zoneName: 'example.com' },
          displayName: 'Example',
          installationSlug: 'example',
        }),
        id: 'status-installation',
        ownershipNonce: '0123456789abcdef0123456789abcdef',
        platformVersion: '1.0.0',
      });
      writeInstallationManifest({
        ...manifest,
        status: 'verifying',
        endpoints: { apiUrl: 'https://api.example.com', dashboardUrl: null, proxyUrl: null },
        operation: {
          id: 'upgrade',
          action: 'upgrade',
          fromVersion: '1.0.0',
          toVersion: '2.0.0',
          phase: 'verifying',
          startedAt: timestamp,
          updatedAt: timestamp,
        },
      });
      await expect(
        runPlatformCommand('.', {
          subcommand: 'status',
          selector: manifest.id,
          check: false,
          json: false,
        }),
      ).rejects.toThrow('503');
      expect(output).toHaveBeenCalledWith('Saved operation: upgrade — verifying');
      expect(output).toHaveBeenCalledWith('Runtime: 1.0.0 → 2.0.0');
      expect(output).not.toHaveBeenCalledWith(expect.stringContaining('is reachable'));
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('reports a disabled platform and how to enable it', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'void-status-'));
    vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', directory);
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    const fetcher = vi.fn(async () =>
      Response.json({ error: 'Platform disabled' }, { status: 503 }),
    );
    vi.stubGlobal('fetch', fetcher);
    try {
      const timestamp = '2026-10-05T00:00:00.000Z';
      const manifest = createPlatformInstallationManifest({
        account: { id: 'account', name: 'Account' },
        createdAt: timestamp,
        deployment: createPlatformDeploymentManifest({
          application: { baseDomain: 'apps.example.com', zoneName: 'example.com' },
          displayName: 'Example',
          installationSlug: 'example',
        }),
        id: 'disabled-installation',
        ownershipNonce: '0123456789abcdef0123456789abcdef',
        platformVersion: '1.0.0',
      });
      writeInstallationManifest({
        ...manifest,
        status: 'disabled',
        endpoints: { apiUrl: 'https://api.example.com', dashboardUrl: null, proxyUrl: null },
      });
      await expect(
        runPlatformCommand('.', {
          subcommand: 'status',
          selector: manifest.id,
          check: false,
          json: false,
        }),
      ).resolves.toBeUndefined();
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(output).toHaveBeenCalledWith(
        'Platform: disabled (API and application traffic are paused).',
      );
      expect(output).toHaveBeenCalledWith('Enable it: void platform enable disabled-installation');
      expect(output).not.toHaveBeenCalledWith(expect.stringContaining('is reachable'));
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('reports an upgrade or repair, not a disabled platform, while maintenance pauses traffic', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'void-status-'));
    vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', directory);
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ error: 'Platform disabled', reason: 'maintenance' }, { status: 503 }),
      ),
    );
    try {
      const manifest = createPlatformInstallationManifest({
        account: { id: 'account', name: 'Account' },
        createdAt: '2026-10-05T00:00:00.000Z',
        deployment: createPlatformDeploymentManifest({
          application: { baseDomain: 'apps.example.com', zoneName: 'example.com' },
          displayName: 'Example',
          installationSlug: 'example',
        }),
        id: 'maintenance-installation',
        ownershipNonce: '0123456789abcdef0123456789abcdef',
        platformVersion: '1.0.0',
      });
      writeInstallationManifest({
        ...manifest,
        status: 'verifying',
        endpoints: { apiUrl: 'https://api.example.com', dashboardUrl: null, proxyUrl: null },
      });
      await expect(
        runPlatformCommand('.', {
          subcommand: 'status',
          selector: manifest.id,
          check: false,
          json: false,
        }),
      ).rejects.toThrow('upgrade or repair');
      expect(output).not.toHaveBeenCalledWith(expect.stringContaining('disabled'));
      expect(output).not.toHaveBeenCalledWith(expect.stringContaining('void platform enable'));
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it.each([
    ['https://api.example.com', 'https://api.example.com'],
    ['api.example.com', 'https://api.example.com'],
    [' api.example.com/ ', 'https://api.example.com'],
    ['api.example.com:8443', 'https://api.example.com:8443'],
    ['http://localhost:8787', 'http://localhost:8787'],
    ['localhost', 'http://localhost'],
    [' localhost:8787/ ', 'http://localhost:8787'],
    ['127.0.0.1:8787', 'http://127.0.0.1:8787'],
    ['[::1]:8787', 'http://[::1]:8787'],
    ['https://localhost:8787', 'https://localhost:8787'],
  ])('discovers %s at %s', async (input, apiUrl) => {
    const response = new Response(JSON.stringify({ ...document, apiUrl }));
    Object.defineProperty(response, 'url', {
      value: `${apiUrl}/.well-known/void-platform`,
    });
    const request = vi.fn(async () => response);

    await expect(discoverPlatform(input, request)).resolves.toMatchObject({
      apiUrl,
      displayName: 'Example',
    });
    expect(request).toHaveBeenCalledWith(
      `${apiUrl}/.well-known/void-platform`,
      expect.objectContaining({ redirect: 'manual' }),
    );
  });

  it.each([
    'http://api.example.com',
    'http://localhost.example.com',
    'http://127.0.0.2',
    'ftp://api.example.com',
    'user@api.example.com',
    'api.example.com/api',
    'api.example.com?token=value',
    'api.example.com#fragment',
  ])('rejects invalid platform input %s before making a request', async (input) => {
    const request = vi.fn();

    await expect(discoverPlatform(input, request)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects custom discovery documents without a proxy origin', async () => {
    const incomplete = { ...document } as Record<string, unknown>;
    delete incomplete.proxyUrl;
    const response = new Response(JSON.stringify(incomplete));
    Object.defineProperty(response, 'url', {
      value: 'https://api.example.com/.well-known/void-platform',
    });

    await expect(discoverPlatform('https://api.example.com', async () => response)).rejects.toThrow(
      'proxyUrl',
    );
  });

  it('rejects discovery documents that claim a different origin', async () => {
    const response = new Response(JSON.stringify(document));
    Object.defineProperty(response, 'url', {
      value: 'https://evil.example/.well-known/void-platform',
    });
    await expect(discoverPlatform('https://api.example.com', async () => response)).rejects.toThrow(
      'origin mismatch',
    );
  });
});
