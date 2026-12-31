import { DEPLOY_ASSET_LIMIT } from '@void/deploy-core';
import { describe, expect, it } from 'vite-plus/test';
import { readPlatformZone } from '../../src/application.ts';
import { platformFeatureOffMessage } from '../../src/features.ts';
import {
  createPlatformDeploymentManifest,
  parsePlatformDeploymentManifest,
} from '../../src/manifest.ts';
import { PLATFORM_API_SUBREQUEST_LIMIT } from '../../src/worker-config.ts';
import { deployment, deploymentInput, workerConfigs } from '../worker-config-fixture.ts';

describe('platform email deployment manifest', () => {
  it.each([{ emailSharedZoneId: 'mail-zone-id' }, { emailSenderDomain: 'mail.example.org' }])(
    'rejects incomplete shared email settings from the factory',
    (email) => {
      expect(() => createPlatformDeploymentManifest({ ...deploymentInput, ...email })).toThrow(
        'requires both emailSenderDomain and emailSharedZoneId',
      );
    },
  );

  it('rejects either incomplete shared email setting while parsing', () => {
    const complete = createPlatformDeploymentManifest({
      ...deploymentInput,
      emailSharedZoneId: 'mail-zone-id',
      emailSenderDomain: 'mail.example.org',
    });
    const { emailSenderDomain: _sender, ...zoneOnly } = complete;
    const { emailSharedZoneId: _zone, ...senderOnly } = complete;

    expect(() => parsePlatformDeploymentManifest(zoneOnly)).toThrow(
      'requires both emailSenderDomain and emailSharedZoneId',
    );
    expect(() => parsePlatformDeploymentManifest(senderOnly)).toThrow(
      'requires both emailSenderDomain and emailSharedZoneId',
    );
  });
});

describe('platform zone', () => {
  it.each([false, true])('tells the API its zone, dedicated: %s', (dedicated) => {
    const { api, dispatch } = workerConfigs({
      deployment: createPlatformDeploymentManifest({
        ...deploymentInput,
        application: {
          baseDomain: dedicated ? 'example.com' : 'apps.example.com',
          zoneName: 'example.com',
          dedicatedZone: dedicated,
        },
      }),
    });
    const vars = api.vars as Record<string, string>;
    expect(readPlatformZone(vars)).toEqual({ name: 'example.com', dedicated });
    // It marks a platform that started on workers.dev, and discovery refuses it anywhere else.
    expect(vars).not.toHaveProperty('PLATFORM_APPLICATION');
    expect(dispatch.vars).not.toHaveProperty('PLATFORM_ZONE');
  });

  it('knows no zone on Void Cloud or on workers.dev', () => {
    expect(readPlatformZone({})).toBeNull();
    const application = {
      baseDomain: 'team.workers.dev',
      zoneName: '',
      dedicatedZone: false,
      workersDev: { subdomain: 'team', installationId: 'team-a1b2c3d4' },
    };
    expect(readPlatformZone({ PLATFORM_APPLICATION: JSON.stringify(application) })).toBeNull();
  });
});

describe('what an app is told about a feature that is off', () => {
  it.each([
    [
      'aiSearch',
      'AI Search is off on Example. A platform administrator can turn it on with `void platform feature ai-search on`.',
    ],
    [
      'sandbox',
      'Sandboxes are off on Example. A platform administrator can turn them on with `void platform feature sandbox on`.',
    ],
    [
      'email',
      'Email is off on Example. A platform administrator can turn it on. Instructions: https://void.cloud/guide/platform/installation/credentials#enable-email',
    ],
    // No command turns these on.
    ['flagship', 'Feature flags are off on Example.'],
    ['managedBuilds', 'Managed builds are off on Example.'],
  ] as const)('names the way to turn %s on', (name, message) => {
    const platform = { PLATFORM_INSTALLATION_ID: 'team', PLATFORM_DISPLAY_NAME: 'Example' };
    expect(platformFeatureOffMessage(name, platform)).toBe(message);
    expect(platformFeatureOffMessage(name, {})).not.toContain('administrator');
  });

  it('links to the Features page of the platform', () => {
    for (const { vars } of [workerConfigs().api, workerConfigs().proxy]) {
      expect(platformFeatureOffMessage('vectorize', vars as Record<string, string>)).toContain(
        'A platform administrator can turn it on: https://api.example.com/admin/features',
      );
      expect(platformFeatureOffMessage('customDomains', vars as Record<string, string>)).toContain(
        'A platform administrator can turn them on: https://api.example.com/admin/features/custom-domains',
      );
    }
  });

  // How the function was called before it knew the platform's display name.
  it('also takes the ID of the installation, or undefined for Void Cloud', () => {
    expect(platformFeatureOffMessage('images', undefined)).toBe(
      platformFeatureOffMessage('images', {}),
    );
    expect(platformFeatureOffMessage('images', 'team')).toBe(
      'Images are off on this platform. A platform administrator can turn them on with `void platform feature images on`.',
    );
  });
});

describe('platform usage queue bindings', () => {
  it('binds the preview entrypoint only after the dispatcher exists at enabled cutover', () => {
    const staging = workerConfigs({ privatePreviews: true, trafficState: 'staging' });
    expect(staging.api.services).toBeUndefined();
    expect(staging.dispatch.services).toEqual([
      { binding: 'PREVIEW_API', service: deployment.resources.apiWorker },
    ]);
    const enabled = workerConfigs({ privatePreviews: true, trafficState: 'enabled' });
    expect(enabled.api.services).toEqual([
      {
        binding: 'PREVIEW_DISPATCH',
        service: deployment.resources.dispatchWorker,
        entrypoint: 'PreviewDispatcher',
      },
    ]);
  });
  it.each([
    { trafficState: 'staging' as const, publicEndpoints: true, bound: false },
    { trafficState: 'sandbox-drain' as const, publicEndpoints: true, bound: false },
    { trafficState: 'enabled' as const, publicEndpoints: false, bound: false },
    { trafficState: 'enabled' as const, publicEndpoints: true, bound: true },
  ])(
    'attaches private proxy health only at enabled cutover: $trafficState / $publicEndpoints',
    ({ trafficState, publicEndpoints, bound }) => {
      const configs = workerConfigs({ proxyHealthBinding: true, trafficState, publicEndpoints });
      expect(configs.api.services).toEqual(
        bound
          ? [{ binding: 'PLATFORM_PROXY', service: deployment.resources.proxyWorker }]
          : undefined,
      );
    },
  );

  it('adds no bootstrap service dependencies, assets or email bindings by default', () => {
    const configs = workerConfigs();
    expect(configs.api.services).toBeUndefined();
    expect(configs.api.assets).toBeUndefined();
    expect(configs.proxy.compatibility_flags).toEqual(['nodejs_compat']);
    expect(configs.proxy.services).toEqual([
      { binding: 'API', service: deployment.resources.apiWorker },
    ]);
    expect(configs.api).not.toHaveProperty('send_email');
    expect(configs.proxy).not.toHaveProperty('send_email');
    expect(configs.emailGateway).not.toHaveProperty('send_email');
    expect(Object.keys(configs).sort()).toEqual([
      'api',
      'dispatch',
      'emailGateway',
      'proxy',
      'tail',
    ]);
  });

  it('routes shared mail through its configured zone, independent of the application zone', () => {
    const mailDeployment = createPlatformDeploymentManifest({
      ...deploymentInput,
      emailSharedZoneId: 'mail-zone-id',
      emailSenderDomain: 'mail.example.org',
      authentication: { accessProtection: true },
      capabilities: { email: true },
    });
    const configs = workerConfigs({
      deployment: mailDeployment,
      runtimeApiAssetsDirectory: '/runtime/api/assets',
    });
    const expected = {
      EMAIL_SHARED_ACCOUNT_ID: 'account',
      EMAIL_SHARED_ZONE_ID: 'mail-zone-id',
      EMAIL_SHARED_INGRESS_NAME: mailDeployment.resources.emailGatewayWorker,
    };
    expect(configs.api.vars).toMatchObject(expected);
    expect(configs.emailGateway.vars).toMatchObject(expected);
    expect(configs.emailGateway.vars).toHaveProperty('PLATFORM_VERSION', '1.0.0');
    expect(configs.api.vars).toHaveProperty('EMAIL_SENDER_DOMAIN', 'mail.example.org');
    expect(configs.proxy.vars).toHaveProperty('EMAIL_SENDER_DOMAIN', 'mail.example.org');
    expect(configs.emailGateway.vars).toHaveProperty('EMAIL_SENDER_DOMAIN', 'mail.example.org');
    expect(configs.api).toHaveProperty('send_email', [{ name: 'EMAIL' }]);
    expect(configs.emailGateway).toHaveProperty('send_email', [{ name: 'SEND_EMAIL' }]);
    expect(configs.proxy).toHaveProperty('send_email', [{ name: 'SEND_EMAIL' }]);
    expect(configs.api.workers_dev).toBe(false);
    expect(configs.proxy.workers_dev).toBe(false);
    expect(configs.emailGateway.workers_dev).toBe(true);
    expect(configs.api.compatibility_flags).toContain('global_fetch_strictly_public');
    expect(configs.api.assets).toEqual({ directory: '/runtime/api/assets' });
    expect(configs.proxy.assets).toBeUndefined();
    expect(configs.api.vars).toHaveProperty(
      'EMAIL_GATEWAY_ORIGIN',
      'https://email-gateway.account.workers.dev',
    );
  });

  it.each([
    {
      apiUrl: 'https://api.example.com',
      proxyUrl: 'https://proxy.example.com',
      workersDev: false,
      publicFetch: false,
    },
    {
      apiUrl: 'https://api.account.workers.dev',
      proxyUrl: 'https://proxy.example.com',
      workersDev: false,
      publicFetch: true,
    },
    {
      apiUrl: 'https://api.example.com',
      proxyUrl: 'https://proxy.account.workers.dev',
      workersDev: false,
      publicFetch: true,
    },
    {
      apiUrl: 'https://api.example.com',
      proxyUrl: 'https://proxy.example.com',
      workersDev: true,
      publicFetch: true,
    },
  ])(
    'adds global_fetch_strictly_public only for workers.dev probes: $apiUrl, $proxyUrl, workersDev=$workersDev',
    ({ apiUrl, proxyUrl, workersDev, publicFetch }) => {
      const configs = workerConfigs({
        apiUrl,
        proxyUrl,
        ...(workersDev
          ? {
              deployment: createPlatformDeploymentManifest({
                ...deploymentInput,
                application: {
                  baseDomain: 'account.workers.dev',
                  zoneName: '',
                  workersDev: { subdomain: 'account', installationId: 'example-123456abcdef' },
                },
              }),
            }
          : {}),
      });
      expect(configs.api.compatibility_flags).toEqual([
        'nodejs_compat',
        ...(publicFetch ? ['global_fetch_strictly_public'] : []),
      ]);
    },
  );

  it('binds the existing queue only to trusted platform producers', () => {
    const configs = workerConfigs();

    expect((configs.api.queues as { producers: Array<unknown> }).producers).toContainEqual({
      binding: 'USAGE_EVENTS_QUEUE',
      queue: deployment.resources.usageQueue,
    });
    expect((configs.dispatch.queues as { producers: Array<unknown> }).producers).toEqual([
      { binding: 'USAGE_QUEUE', queue: deployment.resources.usageQueue },
    ]);
    // The proxy signs Browser Run Quick Action usage with the same queue.
    expect((configs.proxy.queues as { producers: Array<unknown> }).producers).toEqual([
      { binding: 'USAGE_QUEUE', queue: deployment.resources.usageQueue },
    ]);
    expect(configs.proxy.durable_objects).toBeUndefined();
    expect(configs.tail.queues).toBeUndefined();
  });

  it('keeps the account Browser Run binding on the proxy only', () => {
    const configs = workerConfigs();

    expect(String(configs.proxy.compatibility_date) >= '2026-03-24').toBe(true);
    expect(configs.proxy.browser).toEqual({ binding: 'BROWSER' });
    for (const worker of ['api', 'dispatch', 'tail', 'emailGateway'] as const) {
      expect(configs[worker].browser).toBeUndefined();
    }
  });

  it('binds the account Images only on the proxy, and only when enabled', () => {
    expect(workerConfigs().proxy.images).toBeUndefined();
    const enabled = workerConfigs({
      deployment: createPlatformDeploymentManifest({
        ...deploymentInput,
        capabilities: { images: true },
      }),
    });

    expect(enabled.proxy.images).toEqual({ binding: 'IMAGES' });
    const vars = enabled.proxy.vars as Record<string, string>;
    expect(JSON.parse(vars.PLATFORM_CAPABILITIES)).toMatchObject({ images: true });
    for (const worker of ['api', 'dispatch', 'tail', 'emailGateway'] as const) {
      expect(enabled[worker].images).toBeUndefined();
    }
  });

  it('rate limits Browser Run Quick Actions per project in the proxy', () => {
    const configs = workerConfigs();

    expect(configs.proxy.ratelimits).toEqual([
      { name: 'BROWSER_RATE_LIMIT', namespace_id: '7201', simple: { limit: 300, period: 10 } },
      {
        name: 'BROWSER_RATE_LIMIT_FREE',
        namespace_id: '7211',
        simple: { limit: 1, period: 10 },
      },
    ]);
  });

  it('lets the proxy report Browser Run time to the requests dataset', () => {
    const configs = workerConfigs();

    expect(configs.proxy.analytics_engine_datasets).toEqual([
      { binding: 'ANALYTICS', dataset: deployment.resources.requestsDataset },
    ]);
  });

  it('keeps the tail worker off workers.dev and preview URLs when endpoints are public', () => {
    const configs = workerConfigs({
      apiUrl: 'https://api.account.workers.dev',
      proxyUrl: 'https://proxy.account.workers.dev',
      publicEndpoints: true,
    });

    expect(configs.api.workers_dev).toBe(true);
    expect(configs.tail.workers_dev).toBe(false);
    expect(configs.tail.preview_urls).toBe(false);
  });

  it('creates core Durable Objects with SQLite while preserving migration tags', () => {
    const core = [
      { tag: 'v1', new_sqlite_classes: ['UsageCounter'] },
      { tag: 'v2', new_sqlite_classes: ['CronScheduler'] },
      { tag: 'v3', new_sqlite_classes: ['ErrorAlertMonitor'] },
      { tag: 'v4', new_sqlite_classes: ['SandboxConcurrencyCounter'] },
    ];
    // A runtime released before security audits has no scheduler class to migrate.
    expect(workerConfigs().api.migrations).toEqual(core);
    expect(workerConfigs({ securityScanScheduler: true }).api.migrations).toEqual([
      ...core,
      { tag: 'security-audits-v1', new_sqlite_classes: ['SecurityScanScheduler'] },
    ]);
  });
});

describe('security audits Worker configs', () => {
  const workers = ['api', 'dispatch', 'emailGateway', 'proxy', 'tail'] as const;
  const off = () => workerConfigs({ securityScanScheduler: true });
  const readVars = (value: unknown) => {
    const { PLATFORM_CAPABILITIES: capabilities, ...other } = (value ?? {}) as Record<
      string,
      string
    >;
    return { capabilities: capabilities ? JSON.parse(capabilities) : undefined, other };
  };

  it('adds only the scheduler binding and its migration when the capability is off', () => {
    const configs = off();
    const older = workerConfigs();
    const { durable_objects: bindings, migrations: _, ...rest } = configs.api;
    const { durable_objects: olderBindings, migrations: __, ...olderRest } = older.api;
    expect(rest).toEqual(olderRest);
    expect((bindings as { bindings: Array<unknown> }).bindings).toEqual([
      ...(olderBindings as { bindings: Array<unknown> }).bindings,
      { name: 'SECURITY_SCAN_SCHEDULER', class_name: 'SecurityScanScheduler' },
    ]);
    const { api: _api, ...others } = configs;
    const { api: _olderApi, ...olderOthers } = older;
    expect(others).toEqual(olderOthers);
    expect(Object.keys(configs).sort()).toEqual([...workers]);
    expect(JSON.stringify(configs)).not.toContain('securityAudits');
  });

  it('adds only the AI binding on the API Worker when the capability is on', () => {
    const on = workerConfigs({
      securityScanScheduler: true,
      deployment: createPlatformDeploymentManifest({
        ...deploymentInput,
        capabilities: { securityAudits: true },
      }),
    });
    const before = off();
    expect(Object.keys(on).sort()).toEqual([...workers]);
    for (const worker of workers) {
      const { ai, vars, ...rest } = on[worker];
      const { ai: offAi, vars: offVars, ...offRest } = before[worker];
      expect(rest).toEqual(offRest);
      expect(ai).toEqual(worker === 'api' ? { binding: 'AI' } : offAi);
      const now = readVars(vars);
      const was = readVars(offVars);
      expect(now.other).toEqual(was.other);
      expect(now.capabilities).toEqual(
        was.capabilities && { ...was.capabilities, securityAudits: true },
      );
    }
  });
});

// A deploy reads each asset Cloudflare asks for from R2 and uploads it in at
// most one request, all in one invocation of the API Worker.
it('lets one API Worker invocation deploy the most assets a deployment may list', () => {
  expect(workerConfigs().api.limits).toEqual({ subrequests: PLATFORM_API_SUBREQUEST_LIMIT });
  expect(PLATFORM_API_SUBREQUEST_LIMIT).toBeGreaterThanOrEqual(2 * DEPLOY_ASSET_LIMIT);
});
