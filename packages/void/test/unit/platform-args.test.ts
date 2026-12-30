import { execFileSync } from 'node:child_process';
import { assert, describe, expect, it } from 'vite-plus/test';
import { platformCommand } from '../../src/cli/commands/platform.ts';
import { parsePlatformArgs } from '../../src/cli/platform-argv.ts';
import { assertNoninteractivePlatformMutationAcknowledged } from '../../src/cli/platform-lifecycle.ts';
import { platformLifecycleResumeCommand } from '../../src/cli/platform-management.ts';
import { formatPlatformResumeCommand } from '../../src/cli/platform-setup.ts';

describe('platform args', () => {
  const optionValues: Record<string, string> = {
    'control-plane-domain': 'api.example.com',
    'dashboard-url': 'https://dash.example.com:8443',
    'display-name': "-Team's Void",
    'login-methods': 'github,google',
    'outbound-deny': '',
    'storage-location': 'weur',
  };
  it
    .skipIf(process.platform === 'win32')
    .each(['install', 'upgrade', 'repair', 'rollback', 'enable', 'disable'] as const)(
    'prints a %s command with every option it was given',
    (name) => {
      const options = Object.entries(platformCommand.subcommands![name].options!);
      expect(options.length).toBeGreaterThan(0);
      for (const [option, { type, choices }] of options) {
        const value = choices?.[0] ?? optionValues[option] ?? "it's $HOME";
        const given = parsePlatformArgs([
          name,
          ...(name === 'install' ? ['--resume', '--name=id'] : ['id']),
          ...(name === 'rollback' && option !== 'runtime' ? ['--runtime=./earlier'] : []),
          ...(option === 'name'
            ? []
            : [type === 'boolean' ? `--${option}` : `--${option}=${value}`]),
        ]);
        assert('givenOptions' in given);
        const command =
          given.subcommand === 'install'
            ? formatPlatformResumeCommand('void', 'id', given.givenOptions)
            : platformLifecycleResumeCommand(given, 'id');
        // The shell takes the command apart, as it does when someone pastes it.
        const [, , ...args] = execFileSync('sh', ['-c', String.raw`printf '%s\n' ` + command], {
          encoding: 'utf8',
        })
          .slice(0, -1)
          .split('\n');
        expect(parsePlatformArgs(args), command).toEqual(given);
      }
    },
  );

  // As before the command table, show takes the change options; its runner ignores them.
  it('accepts the change options on protection show', () => {
    expect(
      parsePlatformArgs([
        'config',
        'auth',
        'protection',
        'show',
        '--installation',
        'i',
        '--file',
        'f.json',
        '--yes',
      ]),
    ).toMatchObject({ action: 'protection', target: 'show' });
    expect(parsePlatformArgs(['config', 'auth', 'protection', 'show', '--plan'])).toMatchObject({
      action: 'protection',
      target: 'show',
    });
  });
  it('accepts a first API hostname during upgrade', () => {
    expect(
      parsePlatformArgs(['upgrade', 'example', '--control-plane-domain', 'API.example.com.']),
    ).toMatchObject({ selector: 'example', controlPlaneDomain: 'api.example.com' });
    expect(() =>
      parsePlatformArgs(['upgrade', '--control-plane-domain', 'https://api.example.com/']),
    ).toThrow('Invalid domain');
    expect(() =>
      parsePlatformArgs(['repair', '--control-plane-domain', 'api.example.com']),
    ).toThrow();
  });
  it('accepts --storage-location only for install and upgrade', () => {
    for (const command of ['install', 'upgrade']) {
      for (const location of ['apac', 'eeur', 'enam', 'weur', 'wnam', 'oc', 'automatic']) {
        expect(parsePlatformArgs([command, '--storage-location', location])).toMatchObject({
          storageLocation: location,
        });
      }
      expect(parsePlatformArgs([command])).not.toHaveProperty('storageLocation');
      expect(() => parsePlatformArgs([command, '--storage-location', 'wrong'])).toThrow(
        'storage-location',
      );
    }
    for (const command of ['repair', 'rollback', 'enable', 'disable']) {
      expect(() => parsePlatformArgs([command, '--storage-location', 'apac'])).toThrow();
    }
  });
  it('accepts explicit planned choices and rejects contradictory configuration', () => {
    expect(
      parsePlatformArgs([
        'install',
        '--no-control-plane-domain',
        '--no-dedicated-zone',
        '--hyperdrive',
        'drive-id',
        '--login-methods',
        'google,oidc',
        '--no-access-protection',
      ]),
    ).toMatchObject({
      noControlPlaneDomain: true,
      dedicatedZoneSpecified: true,
      hyperdrive: 'drive-id',
      loginMethods: ['google', 'oidc'],
      accessProtection: false,
    });
    for (const flags of [
      ['--control-plane-domain', 'api.example.com', '--no-control-plane-domain'],
      ['--dedicated-zone', '--no-dedicated-zone'],
      ['--access-protection', '--no-access-protection'],
      ['--auth-config', 'auth.json', '--login-methods', 'github'],
      ['--auth-config', 'auth.json', '--access-protection'],
      ['--login-methods', 'unknown'],
      ['--login-methods', 'github,'],
    ]) {
      expect(() => parsePlatformArgs(['install', ...flags])).toThrow();
    }
  });

  it('configures dashboard origins only in install, upgrade, and repair', () => {
    for (const command of ['install', 'upgrade', 'repair']) {
      expect(
        parsePlatformArgs([command, '--dashboard-url', 'https://DASH.example.com:8443/']),
      ).toMatchObject({ dashboardUrl: 'https://dash.example.com:8443' });
      expect(parsePlatformArgs([command])).not.toHaveProperty('dashboardUrl');
      expect(() =>
        parsePlatformArgs([command, '--dashboard-url', 'https://dash.example.com/account']),
      ).toThrow('HTTPS origin');
      expect(() => parsePlatformArgs([command, '--dashboard-url'])).toThrow('requires a value');
    }
    for (const command of ['enable', 'disable', 'rollback', 'uninstall']) {
      expect(() =>
        parsePlatformArgs([command, '--dashboard-url', 'https://dash.example.com']),
      ).toThrow();
    }
  });
  it('accepts --runtime-logs only in install and upgrade', () => {
    for (const command of ['install', 'upgrade']) {
      expect(parsePlatformArgs([command, '--runtime-logs', 'minimal'])).toMatchObject({
        runtimeLogs: 'minimal',
      });
      expect(parsePlatformArgs([command, '--runtime-logs', 'full'])).toMatchObject({
        runtimeLogs: 'full',
      });
      expect(parsePlatformArgs([command])).not.toHaveProperty('runtimeLogs');
      expect(() => parsePlatformArgs([command, '--runtime-logs', 'none'])).toThrow(
        'platform: --runtime-logs must be full or minimal.',
      );
      expect(() => parsePlatformArgs([command, '--runtime-logs'])).toThrow('requires a value');
    }
    for (const command of ['repair', 'rollback', 'enable', 'disable', 'uninstall']) {
      expect(() =>
        parsePlatformArgs([command, '--runtime', 'dir', '--runtime-logs', 'minimal']),
      ).toThrow();
    }
  });
  it('accepts the outbound network policy flags only in upgrade', () => {
    expect(parsePlatformArgs(['upgrade', '--outbound', 'on'])).toMatchObject({ outbound: 'on' });
    expect(parsePlatformArgs(['upgrade', '--outbound', 'off'])).toMatchObject({ outbound: 'off' });
    expect(
      parsePlatformArgs(['upgrade', '--outbound-deny', 'Intranet.example.com, 10.0.0.0/8,']),
    ).toMatchObject({ outboundDeny: ['intranet.example.com', '10.0.0.0/8'] });
    expect(parsePlatformArgs(['upgrade', '--outbound-deny', ''])).toMatchObject({
      outboundDeny: [],
    });
    expect(parsePlatformArgs(['upgrade'])).not.toHaveProperty('outbound');
    expect(parsePlatformArgs(['upgrade'])).not.toHaveProperty('outboundDeny');
    expect(() => parsePlatformArgs(['upgrade', '--outbound', 'yes'])).toThrow(
      'platform: --outbound must be on or off.',
    );
    expect(() => parsePlatformArgs(['upgrade', '--outbound-deny', 'https://x.test'])).toThrow(
      "platform: Outbound deny list entry 'https://x.test' must be a hostname",
    );
    expect(() =>
      parsePlatformArgs(['upgrade', '--outbound', 'off', '--outbound-deny', 'x.test']),
    ).toThrow('cannot be combined with --outbound off');
    for (const command of ['install', 'repair', 'rollback', 'enable', 'disable']) {
      expect(() => parsePlatformArgs([command, '--runtime', 'dir', '--outbound', 'on'])).toThrow();
    }
  });
  it('turns on custom domains only in install, upgrade, and repair', () => {
    for (const command of ['install', 'upgrade', 'repair']) {
      expect(parsePlatformArgs([command, '--custom-domains'])).toMatchObject({
        customDomains: true,
      });
      expect(parsePlatformArgs([command])).not.toHaveProperty('customDomains');
    }
    for (const command of ['enable', 'disable', 'rollback', 'uninstall']) {
      expect(() => parsePlatformArgs([command, '--custom-domains'])).toThrow();
    }
    expect(parsePlatformArgs(['install', '--custom-domains', '--no-dedicated-zone'])).toMatchObject(
      { customDomains: true, dedicatedZone: false },
    );
    expect(() => parsePlatformArgs(['install', '--custom-domains', '--workers-dev'])).toThrow(
      "--custom-domains can't be used with --workers-dev",
    );
  });
  it('turns on Cloudflare Images only in install, upgrade, and repair', () => {
    for (const command of ['install', 'upgrade', 'repair']) {
      expect(parsePlatformArgs([command, '--images'])).toMatchObject({ images: true });
      expect(parsePlatformArgs([command])).not.toHaveProperty('images');
    }
    for (const command of ['enable', 'disable', 'rollback', 'uninstall']) {
      expect(() => parsePlatformArgs([command, '--images'])).toThrow();
    }
  });
  it('turns on Cloudflare Artifacts only in install, upgrade, and repair', () => {
    for (const command of ['install', 'upgrade', 'repair']) {
      expect(parsePlatformArgs([command, '--artifacts'])).toMatchObject({ artifacts: true });
      expect(parsePlatformArgs([command])).not.toHaveProperty('artifacts');
    }
    for (const command of ['enable', 'disable', 'rollback', 'uninstall']) {
      expect(() => parsePlatformArgs([command, '--artifacts'])).toThrow();
    }
  });
  it.each([
    ['--analytics-engine', 'analyticsEngine'],
    ['--media', 'media'],
    ['--web-search', 'webSearch'],
    ['--pipelines', 'pipelines'],
    ['--vectorize', 'vectorize'],
    ['--dynamic-workers', 'dynamicWorkers'],
  ])('turns on a feature with %s only in install, upgrade, and repair', (flag, feature) => {
    for (const command of ['install', 'upgrade', 'repair']) {
      expect(parsePlatformArgs([command, flag])).toMatchObject({ [feature]: true });
      expect(parsePlatformArgs([command])).not.toHaveProperty(feature);
    }
    for (const command of ['enable', 'disable', 'rollback', 'uninstall']) {
      expect(() => parsePlatformArgs([command, flag])).toThrow();
    }
  });

  it('turns on AI Search only in install, upgrade, and repair', () => {
    for (const command of ['install', 'upgrade', 'repair']) {
      expect(parsePlatformArgs([command, '--ai-search'])).toMatchObject({ aiSearch: true });
      expect(parsePlatformArgs([command])).not.toHaveProperty('aiSearch');
    }
    for (const command of ['enable', 'disable', 'rollback', 'uninstall']) {
      expect(() => parsePlatformArgs([command, '--ai-search'])).toThrow();
    }
  });
  it('accepts replacement login settings only in repair', () => {
    expect(parsePlatformArgs(['repair', 'team', '--auth-config', 'auth.json'])).toEqual({
      subcommand: 'repair',
      selector: 'team',
      plan: false,
      runtime: '',
      yes: false,
      givenOptions: { 'auth-config': 'auth.json' },
      authConfig: 'auth.json',
    });
    expect(parsePlatformArgs(['repair'])).not.toHaveProperty('authConfig');
    expect(() => parsePlatformArgs(['repair', '--auth-config'])).toThrow('requires a value');
    for (const command of ['upgrade', 'enable', 'disable', 'uninstall']) {
      expect(() => parsePlatformArgs([command, '--auth-config', 'auth.json'])).toThrow(
        "platform: Unknown option '--auth-config'.",
      );
    }
  });
  it('parses resumable domain setup without confusing app-domain commands', () => {
    expect(
      parsePlatformArgs(['domain', 'set', 'example.com', '--installation', 'team', '--plan']),
    ).toEqual({
      subcommand: 'domain',
      domain: 'example.com',
      selector: 'team',
      zone: '',
      dedicatedZone: false,
      plan: true,
      yes: false,
    });
    expect(() => parsePlatformArgs(['domain', 'set'])).toThrow(
      'platform: Usage: void platform domain set <domain> [options].',
    );
    expect(() => parsePlatformArgs(['domain', 'set', 'example.com', '--plan', '--yes'])).toThrow(
      'either',
    );
  });
  it('makes testing explicit and rejects competing domain choices', () => {
    expect(parsePlatformArgs(['install', '--workers-dev', '--plan'])).toMatchObject({
      workersDev: true,
      plan: true,
    });
    expect(parsePlatformArgs(['install'])).not.toHaveProperty('workersDev');
    for (const flags of [
      ['--zone', 'example.com'],
      ['--application-domain', 'example.com'],
      ['--dedicated-zone'],
    ]) {
      expect(() => parsePlatformArgs(['install', '--workers-dev', ...flags])).toThrow(
        'cannot be combined',
      );
    }
  });
  it('parses connection and lifecycle selectors', () => {
    expect(() => parsePlatformArgs(['connect', 'https://api.example.com'])).toThrow();
    expect(parsePlatformArgs(['repair', 'example-a1b2c3d4', '--plan'])).toEqual({
      subcommand: 'repair',
      givenOptions: { plan: true },
      selector: 'example-a1b2c3d4',
      plan: true,
      runtime: '',
      yes: false,
    });
    expect(parsePlatformArgs(['enable', 'example-a1b2c3d4'])).toEqual({
      subcommand: 'enable',
      givenOptions: {},
      selector: 'example-a1b2c3d4',
      plan: false,
      runtime: '',
      yes: false,
    });
    expect(parsePlatformArgs(['discover', '--account', 'account-id'])).toEqual({
      subcommand: 'discover',
      account: 'account-id',
      selector: '',
    });
    expect(
      parsePlatformArgs([
        'discover',
        '--installation',
        'staging-a1b2c3d4',
        '--account',
        'account-id',
      ]),
    ).toEqual({
      subcommand: 'discover',
      account: 'account-id',
      selector: 'staging-a1b2c3d4',
    });
  });

  it('parses custom runtimes for lifecycle commands that deploy Workers', () => {
    expect(
      parsePlatformArgs([
        'upgrade',
        'example-a1b2c3d4',
        '--runtime',
        'packages/platform/dist/runtime',
        '--yes',
      ]),
    ).toEqual({
      subcommand: 'upgrade',
      givenOptions: { runtime: 'packages/platform/dist/runtime', yes: true },
      selector: 'example-a1b2c3d4',
      plan: false,
      runtime: 'packages/platform/dist/runtime',
      yes: true,
    });
    expect(
      parsePlatformArgs(['install', '--runtime', '/tmp/void-runtime', '--plan']),
    ).toMatchObject({ runtime: '/tmp/void-runtime' });
    expect(() => parsePlatformArgs(['disable', '--runtime', '/tmp/void-runtime'])).toThrow(
      "platform: Unknown option '--runtime'.",
    );
    expect(
      parsePlatformArgs([
        'rollback',
        'example-a1b2c3d4',
        '--runtime',
        '/tmp/earlier-runtime',
        '--from-runtime',
        '/tmp/current-runtime',
        '--plan',
      ]),
    ).toEqual({
      givenOptions: {
        runtime: '/tmp/earlier-runtime',
        'from-runtime': '/tmp/current-runtime',
        plan: true,
      },
      fromRuntime: '/tmp/current-runtime',
      plan: true,
      runtime: '/tmp/earlier-runtime',
      selector: 'example-a1b2c3d4',
      subcommand: 'rollback',
      yes: false,
    });
    expect(() => parsePlatformArgs(['rollback', 'example-a1b2c3d4'])).toThrow(
      'rollback requires --runtime',
    );
  });

  it('parses safe uninstall choices explicitly', () => {
    expect(parsePlatformArgs(['uninstall', '--purge-data', '--keep-zone'])).toEqual({
      subcommand: 'uninstall',
      selector: '',
      plan: false,
      purgeData: true,
      purgeResources: false,
      yes: false,
    });
    expect(() => parsePlatformArgs(['uninstall', '--delete-zone'])).toThrow(
      "platform: Unknown option '--delete-zone'.",
    );
  });

  it('treats --purge-resources as a purge of data and every other created resource', () => {
    expect(parsePlatformArgs(['uninstall', 'team', '--purge-resources', '--plan'])).toEqual({
      subcommand: 'uninstall',
      selector: 'team',
      plan: true,
      purgeData: true,
      purgeResources: true,
      yes: false,
    });
    expect(parsePlatformArgs(['uninstall', '--purge-data', '--purge-resources'])).toMatchObject({
      purgeData: true,
      purgeResources: true,
    });
  });

  it('fails closed for every unacknowledged non-interactive mutation', () => {
    for (const command of [
      'install',
      'upgrade',
      'rollback',
      'repair',
      'disable',
      'enable',
      'uninstall',
    ]) {
      const runtime = command === 'rollback' ? ['--runtime', '/tmp/earlier'] : [];
      const parsed = parsePlatformArgs([command, ...runtime]);
      expect(() => assertNoninteractivePlatformMutationAcknowledged(parsed, false)).toThrow(
        'requires --yes',
      );
      expect(() =>
        assertNoninteractivePlatformMutationAcknowledged(
          parsePlatformArgs([command, ...runtime, '--yes']),
          false,
        ),
      ).not.toThrow();
      expect(() =>
        assertNoninteractivePlatformMutationAcknowledged(
          parsePlatformArgs([command, ...runtime, '--plan']),
          false,
        ),
      ).not.toThrow();
    }
  });
});
