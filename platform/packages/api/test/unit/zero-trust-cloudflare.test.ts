import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  bypassPolicy,
  protectedWildcardApplication,
  reusablePolicyReferences,
  ZeroTrustCloudflareClient,
  ZeroTrustPublicPathOverrideUnsupportedError,
} from '../../src/zero-trust/cloudflare.ts';

function envelope(result: unknown, status = 200): Response {
  return Response.json(
    status >= 400
      ? { success: false, errors: [{ message: 'not found' }] }
      : { success: true, result },
    { status },
  );
}

function applicationSpec(name: string) {
  return {
    name,
    destinations: ['project.apps.example.com'],
    policies: bypassPolicy('Public project'),
  };
}

function applicationFixture() {
  const applications = new Map<string, Record<string, unknown>>();
  let nextId = 1;
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(input.toString()).pathname;
    const policyId = path.match(/\/apps\/([^/]+)\/policies$/)?.[1];
    if (policyId && !init?.method) {
      return envelope(applications.get(policyId)?.policies ?? []);
    }
    const id = path.match(/\/apps\/([^/]+)$/)?.[1];
    if (path.endsWith('/apps') && !init?.method) {
      return envelope([...applications.values()]);
    }
    if (id && init?.method === 'DELETE') {
      return applications.delete(id) ? envelope({ id }) : envelope(null, 404);
    }
    if (init?.method === 'POST' || (id && init?.method === 'PUT')) {
      const appId = id ?? `app-${nextId++}`;
      const application = {
        ...JSON.parse(String(init.body)),
        id: appId,
        aud: `aud-${appId}`,
      };
      applications.set(appId, application);
      return envelope(application);
    }
    if (id && !init?.method) {
      const application = applications.get(id);
      return application ? envelope(application) : envelope(null, 404);
    }
    throw new Error(`unexpected request: ${init?.method ?? 'GET'} ${path}`);
  });
  return {
    applications,
    fetcher,
    client: new ZeroTrustCloudflareClient('account-1', 'secret', fetcher),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ZeroTrustCloudflareClient', () => {
  const healthHostname = 'void-platform-health.apps.example.com';
  const healthDestination = `${healthHostname}/health`;
  function existingHealthApplication() {
    return {
      id: 'installer-health',
      name: 'void-installation-health-dispatch-nonce',
      type: 'self_hosted',
      aud: 'health-audience',
      domain: healthDestination,
      destinations: [{ type: 'public', uri: healthDestination }],
      // Installer defaults need not match project Access session/IdP settings.
      session_duration: '24h',
      policies: bypassPolicy('Void platform health check'),
    };
  }

  it('reuses and rechecks an installer health exception without taking ownership or writing', async () => {
    const { applications, client, fetcher } = applicationFixture();
    const existing = existingHealthApplication();
    applications.set(existing.id, existing);
    const expected = {
      id: existing.id,
      name: existing.name,
      audience: existing.aud,
      destinations: [healthDestination],
    };

    await expect(
      client.ensureHealthApplication('project-health', healthHostname, null),
    ).resolves.toEqual(expected);
    await expect(
      client.ensureHealthApplication('project-health', healthHostname, expected),
    ).resolves.toEqual(expected);
    await expect(
      client.inspectHealthApplication(expected, 'project-health', healthHostname),
    ).resolves.toEqual({ present: true, drifted: false });
    expect(fetcher.mock.calls.every(([, init]) => !init?.method)).toBe(true);
    expect(applications.get(existing.id)).toEqual(existing);
  });

  it.each([
    [
      'extra hostname',
      {
        destinations: [
          { type: 'public', uri: healthDestination },
          { type: 'public', uri: '*.apps.example.com' },
        ],
      },
    ],
    [
      'private destination',
      {
        destinations: [
          { type: 'public', uri: healthDestination },
          { type: 'private', hostname: 'internal.example.com' },
        ],
      },
    ],
    [
      'Worker target',
      { target_criteria: [{ target_attributes: [{ name: 'worker_name', value: ['dispatch'] }] }] },
    ],
    ['allow policy', { policies: [{ decision: 'allow', include: [{ everyone: {} }] }] }],
    ['extra policy', { policies: [...bypassPolicy('Health'), ...bypassPolicy('Other')] }],
    [
      'require rule',
      {
        policies: [
          { ...bypassPolicy('Health')[0], require: [{ email_domain: { domain: 'example.com' } }] },
        ],
      },
    ],
    ['exclude rule', { policies: [{ ...bypassPolicy('Health')[0], exclude: [{ everyone: {} }] }] }],
  ])(
    'rejects an external health exception with %s without changing it',
    async (_label, changes) => {
      const { applications, client, fetcher } = applicationFixture();
      const existing = { ...existingHealthApplication(), ...changes };
      applications.set(existing.id, existing);
      await expect(
        client.ensureHealthApplication('project-health', healthHostname, null),
      ).rejects.toThrow('existing Access');
      expect(fetcher.mock.calls.every(([, init]) => !init?.method)).toBe(true);
      expect(applications.get(existing.id)).toEqual(existing);
    },
  );

  it('rejects ambiguous health exceptions and detects changes to a saved external reference', async () => {
    const { applications, client, fetcher } = applicationFixture();
    const existing = existingHealthApplication();
    applications.set(existing.id, existing);
    applications.set('duplicate', { ...existing, id: 'duplicate', name: 'other-health' });
    await expect(
      client.ensureHealthApplication('project-health', healthHostname, null),
    ).rejects.toThrow('Multiple Access applications');
    applications.delete('duplicate');
    const reference = await client.ensureHealthApplication('project-health', healthHostname, null);
    applications.set(existing.id, { ...existing, aud: 'changed-audience' });
    await expect(
      client.ensureHealthApplication('project-health', healthHostname, reference),
    ).rejects.toThrow('recorded identity');
    applications.delete(existing.id);
    await expect(
      client.ensureHealthApplication('project-health', healthHostname, reference),
    ).rejects.toThrow('missing');
    await expect(
      client.inspectHealthApplication(reference, 'project-health', healthHostname),
    ).resolves.toEqual({ present: false, drifted: true });
    expect(fetcher.mock.calls.every(([, init]) => !init?.method)).toBe(true);
  });

  it('calls the global fetch without binding it to the client by default', async () => {
    const requests: Array<string> = [];
    // Workers rejects a host fetch invoked with any receiver other than the global object.
    vi.stubGlobal('fetch', function (this: unknown, input: string | URL | Request) {
      if (this !== undefined && this !== globalThis) {
        throw new TypeError('Illegal invocation: function called with incorrect `this` reference.');
      }
      requests.push(input.toString());
      return Promise.resolve(envelope({ auth_domain: 'company.cloudflareaccess.com' }));
    });
    const client = new ZeroTrustCloudflareClient('account-1', 'secret');

    await expect(client.getOrganization()).resolves.toEqual({
      teamDomain: 'https://company.cloudflareaccess.com',
      defaultDeny: false,
    });
    expect(requests).toEqual([
      'https://api.cloudflare.com/client/v4/accounts/account-1/access/organizations',
    ]);
  });

  it('validates the organization, selected identity providers, and reusable policies', async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const path = new URL(input.toString()).pathname;
      if (path.endsWith('/organizations')) {
        return envelope({
          auth_domain: 'company.cloudflareaccess.com',
          deny_unmatched_requests: true,
        });
      }
      if (path.endsWith('/identity_providers/idp-1')) {
        return envelope({ id: 'idp-1' });
      }
      if (path.endsWith('/policies/policy-1')) {
        return envelope({
          id: 'policy-1',
          decision: 'allow',
          include: [{ email_domain: { domain: 'example.com' } }],
        });
      }
      throw new Error(`unexpected request: ${input}`);
    });
    const client = new ZeroTrustCloudflareClient('account-1', 'secret', fetcher);

    await expect(
      client.validateSelection({ identityProviderIds: ['idp-1'], policyIds: ['policy-1'] }),
    ).resolves.toEqual({ teamDomain: 'https://company.cloudflareaccess.com', defaultDeny: true });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('rejects policies that can bypass company identity', async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const path = new URL(input.toString()).pathname;
      if (path.endsWith('/organizations')) {
        return envelope({ auth_domain: 'company.cloudflareaccess.com' });
      }
      if (path.endsWith('/identity_providers/idp-1')) {
        return envelope({ id: 'idp-1' });
      }
      return envelope({ decision: 'allow', include: [{ everyone: {} }] });
    });
    const client = new ZeroTrustCloudflareClient('account-1', 'secret', fetcher);

    await expect(
      client.validateSelection({ identityProviderIds: ['idp-1'], policyIds: ['unsafe'] }),
    ).rejects.toThrow('must not allow Everyone');
  });

  it('rejects an allow policy with a non-identity alternative', async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const path = new URL(input.toString()).pathname;
      if (path.endsWith('/organizations')) {
        return envelope({ auth_domain: 'company.cloudflareaccess.com' });
      }
      if (path.endsWith('/identity_providers/idp-1')) {
        return envelope({ id: 'idp-1' });
      }
      return envelope({
        decision: 'allow',
        include: [{ email_domain: { domain: 'example.com' } }, { country: { country_code: 'US' } }],
      });
    });
    const client = new ZeroTrustCloudflareClient('account-1', 'secret', fetcher);

    await expect(
      client.validateSelection({ identityProviderIds: ['idp-1'], policyIds: ['mixed'] }),
    ).rejects.toThrow('must restrict company identities');
  });

  it('creates, verifies, updates, and deletes a self-hosted application', async () => {
    const applications = new Map<string, Record<string, unknown>>();
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input.toString());
      const appMatch = url.pathname.match(/\/apps\/([^/]+)$/);
      if (url.pathname.endsWith('/apps') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        const app = { ...body, id: 'app-1', aud: 'aud-1' };
        applications.set('app-1', app);
        return envelope(app);
      }
      if (url.pathname.endsWith('/apps')) {
        return envelope([...applications.values()]);
      }
      if (appMatch && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        const app = { ...body, id: appMatch[1], aud: 'aud-1' };
        applications.set(appMatch[1], app);
        return envelope(app);
      }
      if (appMatch && init?.method === 'DELETE') {
        applications.delete(appMatch[1]);
        return envelope({ id: appMatch[1] });
      }
      if (appMatch) {
        const app = applications.get(appMatch[1]);
        return app ? envelope(app) : envelope(null, 404);
      }
      throw new Error(`unexpected request: ${input}`);
    });
    const client = new ZeroTrustCloudflareClient('account-1', 'secret', fetcher);
    const spec = {
      name: 'void-installation-project-zero-trust',
      destinations: ['*.apps.example.com'],
      allowedIdentityProviderIds: ['idp-1'],
      policies: reusablePolicyReferences(['policy-1']),
    };

    const created = await client.ensureApplication(spec);
    expect(created).toEqual({
      id: 'app-1',
      name: spec.name,
      audience: 'aud-1',
      destinations: spec.destinations,
    });
    const createCall = fetcher.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(String(createCall?.[1]?.body))).toMatchObject({
      type: 'self_hosted',
      domain: '*.apps.example.com',
      allowed_idps: ['idp-1'],
      policies: [{ id: 'policy-1', precedence: 1 }],
    });

    await client.ensureApplication(spec, { id: created.id, name: created.name });
    expect(fetcher.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(true);
    await expect(client.inspectApplication(created, spec)).resolves.toEqual({
      present: true,
      drifted: false,
    });
    applications.set('app-1', { ...applications.get('app-1'), allowed_idps: ['other-idp'] });
    await expect(client.inspectApplication(created, spec)).resolves.toEqual({
      present: true,
      drifted: true,
    });
    applications.set('app-1', {
      ...applications.get('app-1'),
      allowed_idps: ['idp-1'],
      destinations: [
        { type: 'public', uri: '*.apps.example.com' },
        { type: 'public', uri: 'unexpected.example.com' },
      ],
    });
    await expect(client.inspectApplication(created, spec)).resolves.toEqual({
      present: true,
      drifted: true,
    });
    await client.deleteApplication(created.id, created.name);
    expect(applications.size).toBe(0);
    expect(
      fetcher.mock.calls.filter(
        ([input, init]) => new URL(input.toString()).pathname.endsWith('/apps') && !init?.method,
      ),
    ).toHaveLength(1);
  });

  it('recovers and deletes an application from a durable name checkpoint', async () => {
    const application = {
      id: 'created-before-checkpoint',
      name: 'void-installation-public-project',
      aud: 'aud-recovered',
      domain: 'project.apps.example.com',
      destinations: [{ type: 'public', uri: 'project.apps.example.com' }],
    };
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(input.toString()).pathname;
      if (path.endsWith('/apps') && !init?.method) {
        return envelope([application]);
      }
      if (path.endsWith(`/apps/${application.id}`) && init?.method === 'PUT') {
        return envelope({
          ...JSON.parse(String(init.body)),
          id: application.id,
          aud: application.aud,
        });
      }
      if (path.endsWith(`/apps/${application.id}`) && init?.method === 'DELETE') {
        return envelope({ id: application.id });
      }
      throw new Error(`unexpected request: ${init?.method ?? 'GET'} ${path}`);
    });
    const client = new ZeroTrustCloudflareClient('account-1', 'secret', fetcher);
    const recovered = await client.ensureApplication(
      {
        name: application.name,
        destinations: ['project.apps.example.com'],
        policies: bypassPolicy('Public project'),
      },
      { name: application.name },
    );
    expect(recovered.id).toBe(application.id);

    await client.deleteApplication(null, application.name);
    expect(fetcher.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(true);
  });

  it('rejects a mutation response that retains a stale protection policy', async () => {
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(input.toString()).pathname;
      if (path.endsWith('/apps') && !init?.method) {
        return envelope([]);
      }
      if (path.endsWith('/apps') && init?.method === 'POST') {
        return envelope({
          ...JSON.parse(String(init.body)),
          id: 'app-stale-policy',
          aud: 'aud-stale-policy',
          policies: [{ id: 'old-policy', precedence: 1 }],
        });
      }
      throw new Error(`unexpected request: ${init?.method ?? 'GET'} ${path}`);
    });
    const client = new ZeroTrustCloudflareClient('account-1', 'secret', fetcher);

    await expect(
      client.ensureApplication({
        name: 'void-protected-project',
        destinations: ['project.apps.example.com'],
        allowedIdentityProviderIds: ['idp-1'],
        policies: reusablePolicyReferences(['policy-1']),
      }),
    ).rejects.toThrow('did not retain the requested application configuration');
  });

  it('does not adopt or mutate an unrecorded same-name application', async () => {
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(input.toString()).pathname;
      if (path.endsWith('/apps') && !init?.method) {
        return envelope([
          {
            id: 'unowned-app',
            name: 'void-installation-project-zero-trust',
            aud: 'unowned-audience',
            domain: '*.apps.example.com',
          },
        ]);
      }
      throw new Error(`unexpected mutation: ${init?.method ?? 'GET'} ${path}`);
    });
    const client = new ZeroTrustCloudflareClient('account-1', 'secret', fetcher);

    await expect(
      client.ensureApplication({
        name: 'void-installation-project-zero-trust',
        destinations: ['*.apps.example.com'],
        policies: reusablePolicyReferences(['policy-1']),
      }),
    ).rejects.toThrow('exists without a recorded Void creation intent');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  describe.each(['ensure', 'delete'] as const)(
    '%s with concurrent application changes',
    (operation) => {
      it('reads a recorded ID created after an earlier inventory instead of treating it as absent', async () => {
        const { applications, client, fetcher } = applicationFixture();
        await client.ensureApplication(applicationSpec('void-earlier-project'));
        const spec = applicationSpec('void-concurrent-project');
        applications.set('concurrent-app', { id: 'concurrent-app', name: spec.name });
        fetcher.mockClear();

        if (operation === 'ensure') {
          await expect(
            client.ensureApplication(spec, { id: 'concurrent-app', name: spec.name }),
          ).resolves.toMatchObject({ id: 'concurrent-app' });
          expect(applications.size).toBe(2);
        } else {
          await client.deleteApplication('concurrent-app', spec.name);
          expect(applications.has('concurrent-app')).toBe(false);
        }
        expect(
          fetcher.mock.calls.map(([input, init]) => [
            new URL(input.toString()).pathname,
            init?.method ?? 'GET',
          ]),
        ).toEqual([
          ['/client/v4/accounts/account-1/access/apps/concurrent-app', 'GET'],
          [
            '/client/v4/accounts/account-1/access/apps/concurrent-app',
            operation === 'ensure' ? 'PUT' : 'DELETE',
          ],
        ]);
      });

      it('recovers a durable name checkpoint from a fresh inventory', async () => {
        const { applications, client, fetcher } = applicationFixture();
        await client.ensureApplication(applicationSpec('void-earlier-project'));
        const spec = applicationSpec('void-concurrent-project');
        applications.set('checkpoint-app', { id: 'checkpoint-app', name: spec.name });
        fetcher.mockClear();

        if (operation === 'ensure') {
          await expect(client.ensureApplication(spec, { name: spec.name })).resolves.toMatchObject({
            id: 'checkpoint-app',
          });
          expect(applications.size).toBe(2);
        } else {
          await client.deleteApplication(null, spec.name);
          expect(applications.has('checkpoint-app')).toBe(false);
        }
        expect(fetcher).toHaveBeenCalledTimes(2);
        expect(new URL(fetcher.mock.calls[0][0].toString()).pathname).toMatch(/\/apps$/);
        expect(fetcher.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
      });

      it('does not recover an earlier name match after the application was renamed', async () => {
        const { applications, client, fetcher } = applicationFixture();
        const spec = applicationSpec('void-project');
        const created = await client.ensureApplication(spec);
        applications.set(created.id, {
          ...applications.get(created.id),
          name: 'unowned-application',
        });
        fetcher.mockClear();

        if (operation === 'ensure') {
          const recovered = await client.ensureApplication(spec, { name: spec.name });
          expect(recovered.id).not.toBe(created.id);
        } else {
          await client.deleteApplication(null, spec.name);
        }
        expect(applications.get(created.id)?.name).toBe('unowned-application');
        expect(
          fetcher.mock.calls.every(
            ([input]) => !new URL(input.toString()).pathname.endsWith(`/apps/${created.id}`),
          ),
        ).toBe(true);
      });

      it('rejects ambiguous name recovery after another application acquires the same name', async () => {
        const { applications, client, fetcher } = applicationFixture();
        const spec = applicationSpec('void-project');
        await client.ensureApplication(spec);
        applications.set('duplicate-app', { id: 'duplicate-app', name: spec.name });
        fetcher.mockClear();

        const result =
          operation === 'ensure'
            ? client.ensureApplication(spec, { name: spec.name })
            : client.deleteApplication(null, spec.name);
        await expect(result).rejects.toThrow('Multiple Cloudflare Access applications');
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(applications.size).toBe(2);
      });

      it('preserves inventory errors during name checkpoint recovery', async () => {
        const { client, fetcher } = applicationFixture();
        const spec = applicationSpec('void-project');
        await client.ensureApplication(spec);
        fetcher.mockClear();
        fetcher.mockResolvedValueOnce(envelope(null, 429));

        const result =
          operation === 'ensure'
            ? client.ensureApplication(spec, { name: spec.name })
            : client.deleteApplication(null, spec.name);
        await expect(result).rejects.toThrow('HTTP 429');
        expect(fetcher).toHaveBeenCalledTimes(1);
      });

      it('refuses a recorded ID that was renamed after an earlier inventory', async () => {
        const { applications, client, fetcher } = applicationFixture();
        const spec = applicationSpec('void-project');
        const created = await client.ensureApplication(spec);
        applications.set(created.id, {
          ...applications.get(created.id),
          name: 'unowned-application',
        });
        fetcher.mockClear();

        const result =
          operation === 'ensure'
            ? client.ensureApplication(spec, created)
            : client.deleteApplication(created.id, spec.name);
        await expect(result).rejects.toThrow('no longer has its Void-owned name');
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(fetcher.mock.calls[0][1]?.method).toBeUndefined();
      });

      it("recovers the replacement holding a missing recorded ID's name", async () => {
        const { applications, client, fetcher } = applicationFixture();
        const spec = applicationSpec('void-project');
        const created = await client.ensureApplication(spec);
        const recorded = applications.get(created.id)!;
        applications.delete(created.id);
        // Void recreated the application, but the create response was lost.
        applications.set('replacement-app', {
          ...recorded,
          id: 'replacement-app',
          aud: 'aud-replacement-app',
        });
        fetcher.mockClear();

        if (operation === 'ensure') {
          await expect(client.ensureApplication(spec, created)).resolves.toMatchObject({
            id: 'replacement-app',
            audience: 'aud-replacement-app',
          });
          expect(fetcher.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual([
            'GET',
            'GET',
            'PUT',
          ]);
          expect([...applications.keys()]).toEqual(['replacement-app']);
        } else {
          await expect(client.deleteApplication(created.id, spec.name)).resolves.toBe(true);
          expect(applications.size).toBe(0);
        }
      });

      it('rejects a missing recorded ID when several applications hold its name', async () => {
        const { applications, client, fetcher } = applicationFixture();
        const spec = applicationSpec('void-project');
        const created = await client.ensureApplication(spec);
        applications.delete(created.id);
        applications.set('replacement-app', { id: 'replacement-app', name: spec.name });
        applications.set('duplicate-app', { id: 'duplicate-app', name: spec.name });
        fetcher.mockClear();

        const result =
          operation === 'ensure'
            ? client.ensureApplication(spec, created)
            : client.deleteApplication(created.id, spec.name);
        await expect(result).rejects.toThrow('Multiple Cloudflare Access applications');
        expect(fetcher.mock.calls.every(([, init]) => !init?.method)).toBe(true);
        expect(applications.size).toBe(2);
      });

      it('treats an authoritative 404 as an absent recorded application', async () => {
        const { applications, client } = applicationFixture();
        const spec = applicationSpec('void-project');
        const created = await client.ensureApplication(spec);
        applications.delete(created.id);

        if (operation === 'ensure') {
          const recreated = await client.ensureApplication(spec, created);
          expect(recreated.id).not.toBe(created.id);
          expect(applications.size).toBe(1);
        } else {
          await expect(client.deleteApplication(created.id, spec.name)).resolves.toBe(false);
          expect(applications.size).toBe(0);
        }
      });

      it.each([403, 429, 500])(
        'preserves provider failure HTTP %s instead of treating the ID as absent',
        async (status) => {
          const fetcher = vi.fn<typeof fetch>(async () => envelope(null, status));
          const client = new ZeroTrustCloudflareClient('account-1', 'secret', fetcher);
          const spec = applicationSpec('void-project');
          const result =
            operation === 'ensure'
              ? client.ensureApplication(spec, { id: 'recorded-app', name: spec.name })
              : client.deleteApplication('recorded-app', spec.name);

          await expect(result).rejects.toThrow(`HTTP ${status}`);
          expect(fetcher).toHaveBeenCalledTimes(1);
          expect(new URL(fetcher.mock.calls[0][0].toString()).pathname).toMatch(
            /\/apps\/recorded-app$/,
          );
        },
      );

      it('rejects a read response for a different application ID', async () => {
        const spec = applicationSpec('void-project');
        const fetcher = vi.fn(async () => envelope({ id: 'different-app', name: spec.name }));
        const client = new ZeroTrustCloudflareClient('account-1', 'secret', fetcher);
        const result =
          operation === 'ensure'
            ? client.ensureApplication(spec, { id: 'recorded-app', name: spec.name })
            : client.deleteApplication('recorded-app', spec.name);

        await expect(result).rejects.toThrow('different Access application id');
        expect(fetcher).toHaveBeenCalledTimes(1);
      });
    },
  );

  it('rejects an unowned same-name application added after an earlier inventory', async () => {
    const { applications, client, fetcher } = applicationFixture();
    await client.ensureApplication(applicationSpec('void-earlier-project'));
    const spec = applicationSpec('void-project');
    applications.set('unowned-app', { id: 'unowned-app', name: spec.name });
    fetcher.mockClear();

    await expect(client.ensureApplication(spec)).rejects.toThrow(
      'without a recorded Void creation intent',
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(applications.size).toBe(2);
  });

  function pagedInventoryFetcher(pageOf: (page: number, perPage: number) => Array<unknown>) {
    return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input.toString());
      if (url.pathname.endsWith('/apps') && !init?.method) {
        return envelope(
          pageOf(Number(url.searchParams.get('page')), Number(url.searchParams.get('per_page'))),
        );
      }
      const id = url.pathname.match(/\/apps\/([^/]+)$/)?.[1];
      if (id && init?.method === 'DELETE') {
        return envelope({ id });
      }
      throw new Error(`unexpected request: ${init?.method ?? 'GET'} ${url.pathname}`);
    });
  }

  it('finds a named application beyond the first 500 in a paged inventory', async () => {
    const applications = Array.from({ length: 2500 }, (_, index) => ({
      id: `app-${index}`,
      name: `unrelated-${index}`,
    }));
    applications[2300] = { id: 'owned-app', name: 'void-installation-public-project' };
    const fetcher = pagedInventoryFetcher((page, perPage) =>
      applications.slice((page - 1) * perPage, page * perPage),
    );
    const client = new ZeroTrustCloudflareClient('account-1', 'secret', fetcher);

    await client.deleteApplication(null, 'void-installation-public-project');

    const calls = fetcher.mock.calls.map(([input, init]) => {
      const url = new URL(input.toString());
      return `${init?.method ?? 'GET'} ${url.pathname.split('/access/')[1]}${url.search}`;
    });
    expect(calls).toEqual([
      'GET apps?page=1&per_page=1000',
      'GET apps?page=2&per_page=1000',
      'GET apps?page=3&per_page=1000',
      'DELETE apps/owned-app',
    ]);
  });

  it('reconciles a full twentieth page after confirming the inventory ends there', async () => {
    const fetcher = pagedInventoryFetcher((page, perPage) =>
      page > 20
        ? []
        : Array.from({ length: perPage }, (_, index) => ({
            id: `app-${page}-${index}`,
            name: page === 20 && index === perPage - 1 ? 'owned-app' : 'unrelated',
          })),
    );
    const client = new ZeroTrustCloudflareClient('account-1', 'secret', fetcher);
    await client.deleteApplication(null, 'owned-app');
    expect(fetcher.mock.calls.at(-1)?.[1]?.method).toBe('DELETE');
    expect(new URL(String(fetcher.mock.calls.at(-1)?.[0])).pathname).toMatch(/\/apps\/app-20-999$/);
  });

  it.each([1, 1000])('refuses an inventory with %i more apps past the limit', async (extra) => {
    const fetcher = pagedInventoryFetcher((page, perPage) =>
      Array.from({ length: page > 20 ? extra : perPage }, (_, index) => ({
        id: `app-${page}-${index}`,
        name: page === 1 && index === 0 ? 'void-installation-public-project' : 'unrelated',
      })),
    );
    const client = new ZeroTrustCloudflareClient('account-1', 'secret', fetcher);

    await expect(
      client.deleteApplication(null, 'void-installation-public-project'),
    ).rejects.toThrow('cannot read a complete inventory');
    expect(fetcher).toHaveBeenCalledTimes(21);
    expect(fetcher.mock.calls.every(([, init]) => !init?.method)).toBe(true);
  });

  describe('public path overrides', () => {
    const overrideSpec = protectedWildcardApplication({
      name: 'void-inst-project-zero-trust',
      wildcardDestinations: ['*.apps.example.com'],
      allowedIdentityProviderIds: ['idp-1'],
      policyIds: ['policy-1'],
      healthOverrideHostname: 'void-platform-health.apps.example.com',
    });

    it('writes destinations[].overrides and verifies persistence via fresh GET read-back', async () => {
      const { applications, client, fetcher } = applicationFixture();
      const managed = await client.ensureApplication(overrideSpec);
      expect(managed.destinations).toEqual([
        '*.apps.example.com',
        'void-platform-health.apps.example.com',
      ]);
      const calls = fetcher.mock.calls.map(([input, init]) => [
        init?.method ?? 'GET',
        new URL(String(input)).pathname.split('/access/')[1],
      ]);
      // Must perform a fresh GET after POST to verify Cloudflare did not strip overrides.
      expect(calls).toEqual([
        ['GET', 'apps'],
        ['POST', 'apps'],
        ['GET', `apps/${managed.id}`],
      ]);
      const saved = applications.get(managed.id);
      expect(saved?.destinations).toEqual([
        { type: 'public', uri: '*.apps.example.com' },
        {
          type: 'public',
          uri: 'void-platform-health.apps.example.com',
          overrides: [{ behavior: 'public', path_pattern: '/health' }],
        },
      ]);
      await expect(client.inspectApplication(managed, overrideSpec)).resolves.toEqual({
        present: true,
        drifted: false,
      });

      // Stripping or widening the override on Cloudflare must report drift.
      applications.set(managed.id, {
        ...saved,
        destinations: [
          { type: 'public', uri: '*.apps.example.com' },
          {
            type: 'public',
            uri: 'void-platform-health.apps.example.com',
            overrides: [{ behavior: 'public', path_pattern: '/health*' }],
          },
        ],
      });
      await expect(client.inspectApplication(managed, overrideSpec)).resolves.toEqual({
        present: true,
        drifted: true,
      });
    });

    it('fails closed with manual instructions when Cloudflare silently strips overrides on read-back', async () => {
      const stored = new Map<string, Record<string, unknown>>();
      const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/apps') && !init?.method) {
          return envelope([...stored.values()]);
        }
        if (url.pathname.endsWith('/apps') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          const created = { ...body, id: 'app-stripped', aud: 'aud-1' };
          // Simulate an account that echoes POST or omits overrides on GET read-back.
          stored.set('app-stripped', {
            ...created,
            destinations: (body.destinations as Array<Record<string, unknown>>).map(({ uri }) => ({
              type: 'public',
              uri,
            })),
          });
          return envelope(created);
        }
        if (url.pathname.endsWith('/apps/app-stripped') && !init?.method) {
          return envelope(stored.get('app-stripped'));
        }
        if (url.pathname.endsWith('/apps/app-stripped') && init?.method === 'DELETE') {
          stored.delete('app-stripped');
          return envelope({ id: 'app-stripped' });
        }
        throw new Error(`unexpected ${init?.method ?? 'GET'} ${url.pathname}`);
      });
      const client = new ZeroTrustCloudflareClient('account-1', 'secret', fetcher);

      const error = await client.ensureApplication(overrideSpec).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ZeroTrustPublicPathOverrideUnsupportedError);
      expect(String(error)).toContain('did not retain the public path override');
      expect(String(error)).toContain('newly created Access application was removed');
      expect(String(error)).toContain('Manage public paths');
      expect(stored.size).toBe(0);
    });

    it('restores the previous Access app with normalized PUT policies when Cloudflare silently strips overrides on PUT', async () => {
      const previous = {
        id: 'app-existing',
        aud: 'aud-existing',
        name: overrideSpec.name,
        type: 'self_hosted',
        domain: '*.apps.example.com',
        destinations: [{ type: 'public', uri: '*.apps.example.com' }],
        session_duration: '12h',
        allowed_idps: ['idp-1'],
        auto_redirect_to_identity: true,
        // Realistic GET /access/apps/:id policy shapes including read-only fields.
        policies: [
          {
            id: 'policy-1',
            uid: 'uid-policy-1',
            name: 'Employees',
            decision: 'allow',
            precedence: 1,
            reusable: true,
            include: [{ email_domain: { domain: 'example.com' } }],
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          },
          {
            id: 'inline-1',
            uid: 'uid-inline-1',
            name: 'Inline Allow',
            decision: 'allow',
            precedence: 2,
            reusable: false,
            include: [{ email: { email: 'admin@example.com' } }],
            require: [],
            exclude: [],
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          },
        ],
      };
      let live: Record<string, unknown> = { ...previous };
      const putBodies: Array<Record<string, unknown>> = [];
      const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/apps/app-existing') && !init?.method) {
          return envelope(live);
        }
        if (url.pathname.endsWith('/apps/app-existing') && init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          putBodies.push(body);
          live = {
            ...live,
            ...body,
            destinations: (body.destinations as Array<Record<string, unknown>>).map(({ uri }) => ({
              type: 'public',
              uri,
            })),
          };
          return envelope(live);
        }
        throw new Error(`unexpected ${init?.method ?? 'GET'} ${url.pathname}`);
      });
      const client = new ZeroTrustCloudflareClient('account-1', 'secret', fetcher);

      const error = await client
        .ensureApplication(overrideSpec, { id: 'app-existing', name: overrideSpec.name })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ZeroTrustPublicPathOverrideUnsupportedError);
      expect(String(error)).toContain('Existing Access protection was restored');
      // First PUT attempted the override; second PUT restored the previous app with clean PUT policies.
      expect(putBodies).toHaveLength(2);
      expect(putBodies[1]?.policies).toEqual([
        { id: 'policy-1', precedence: 1 },
        {
          name: 'Inline Allow',
          decision: 'allow',
          precedence: 2,
          include: [{ email: { email: 'admin@example.com' } }],
          require: [],
          exclude: [],
        },
      ]);
      expect(live.destinations).toEqual([{ type: 'public', uri: '*.apps.example.com' }]);
    });

    it('detects unexpected overrides added to Void-managed apps that should have zero overrides', async () => {
      const { applications, client } = applicationFixture();
      const plainSpec = protectedWildcardApplication({
        name: 'void-inst-plain-wildcard',
        wildcardDestinations: ['*.apps.example.com'],
        allowedIdentityProviderIds: ['idp-1'],
        policyIds: ['policy-1'],
      });
      const managed = await client.ensureApplication(plainSpec);
      await expect(client.inspectApplication(managed, plainSpec)).resolves.toEqual({
        present: true,
        drifted: false,
      });

      applications.set(managed.id, {
        ...applications.get(managed.id),
        destinations: [
          {
            type: 'public',
            uri: '*.apps.example.com',
            overrides: [{ behavior: 'public', path_pattern: '/admin' }],
          },
        ],
      });
      await expect(client.inspectApplication(managed, plainSpec)).resolves.toEqual({
        present: true,
        drifted: true,
      });
    });

    it('names every affected override hostname on multi-override rejection and read-back strip', async () => {
      const multiOverrideSpec = {
        name: 'void-inst-domain-prepare',
        destinations: [
          { type: 'public' as const, uri: 'void-llation-test-*.team.workers.dev' },
          {
            type: 'public' as const,
            uri: 'void-test-dispatch.team.workers.dev',
            overrides: [{ behavior: 'public' as const, path_pattern: '/health' }],
          },
          {
            type: 'public' as const,
            uri: 'void-platform-health.apps.example.com',
            overrides: [{ behavior: 'public' as const, path_pattern: '/health' }],
          },
        ],
        allowedIdentityProviderIds: ['idp-1'],
        policies: reusablePolicyReferences(['policy-1']),
      };

      // HTTP 400 rejection lists both override hostnames.
      const rejectFetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/apps') && !init?.method) {
          return envelope([]);
        }
        return new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 12_130, message: 'invalid overrides' }],
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      });
      const rejectClient = new ZeroTrustCloudflareClient('account-1', 'secret', rejectFetcher);
      const rejectError = await rejectClient
        .ensureApplication(multiOverrideSpec)
        .catch((e: unknown) => e);
      expect(rejectError).toBeInstanceOf(ZeroTrustPublicPathOverrideUnsupportedError);
      expect(String(rejectError)).toContain('void-test-dispatch.team.workers.dev/health');
      expect(String(rejectError)).toContain('void-platform-health.apps.example.com/health');

      // Read-back strip of only the new custom-domain override pinpoints that new hostname.
      const partialStripFetcher = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(String(input));
          if (url.pathname.endsWith('/apps') && !init?.method) {
            return envelope([]);
          }
          if (url.pathname.endsWith('/apps') && init?.method === 'POST') {
            return envelope({ ...JSON.parse(String(init.body)), id: 'app-multi', aud: 'aud-1' });
          }
          if (url.pathname.endsWith('/apps/app-multi') && !init?.method) {
            return envelope({
              id: 'app-multi',
              aud: 'aud-1',
              name: multiOverrideSpec.name,
              destinations: [
                { type: 'public', uri: 'void-llation-test-*.team.workers.dev' },
                {
                  type: 'public',
                  uri: 'void-test-dispatch.team.workers.dev',
                  overrides: [{ behavior: 'public', path_pattern: '/health' }],
                },
                { type: 'public', uri: 'void-platform-health.apps.example.com' },
              ],
            });
          }
          if (url.pathname.endsWith('/apps/app-multi') && init?.method === 'DELETE') {
            return envelope({ id: 'app-multi' });
          }
          throw new Error(`unexpected ${init?.method ?? 'GET'} ${url.pathname}`);
        },
      );
      const partialClient = new ZeroTrustCloudflareClient(
        'account-1',
        'secret',
        partialStripFetcher,
      );
      const stripError = await partialClient
        .ensureApplication(multiOverrideSpec)
        .catch((e: unknown) => e);
      expect(stripError).toBeInstanceOf(ZeroTrustPublicPathOverrideUnsupportedError);
      expect(String(stripError)).toContain('void-platform-health.apps.example.com/health');
      expect(String(stripError)).not.toContain('void-test-dispatch.team.workers.dev/health');
    });

    it('skips PUT when an existing override application already matches spec (manual dashboard recovery)', async () => {
      const existing = {
        id: 'app-manual',
        aud: 'aud-manual',
        name: overrideSpec.name,
        type: 'self_hosted',
        domain: '*.apps.example.com',
        destinations: [
          { type: 'public', uri: '*.apps.example.com' },
          {
            type: 'public',
            uri: 'void-platform-health.apps.example.com',
            overrides: [{ behavior: 'public', path_pattern: '/health' }],
          },
        ],
        session_duration: '12h',
        allowed_idps: ['idp-1'],
        auto_redirect_to_identity: true,
        policies: [{ id: 'policy-1', precedence: 1 }],
      };
      const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/apps/app-manual') && !init?.method) {
          return envelope(existing);
        }
        throw new Error(`unexpected ${init?.method ?? 'GET'} ${url.pathname}`);
      });
      const client = new ZeroTrustCloudflareClient('account-1', 'secret', fetcher);
      const managed = await client.ensureApplication(overrideSpec, {
        id: 'app-manual',
        name: overrideSpec.name,
      });
      expect(managed.id).toBe('app-manual');
      expect(fetcher.mock.calls.every(([, init]) => !init?.method)).toBe(true);
    });

    it('does not misclassify generic 400 errors as public path override unsupported', async () => {
      const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/apps') && !init?.method) {
          return envelope([]);
        }
        if (url.pathname.endsWith('/apps') && init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              success: false,
              errors: [{ code: 12_130, message: 'access.api.error.not_enabled: plan not enabled' }],
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
        throw new Error(`unexpected ${init?.method ?? 'GET'} ${url.pathname}`);
      });
      const client = new ZeroTrustCloudflareClient('account-1', 'secret', fetcher);

      const error = await client.ensureApplication(overrideSpec).catch((e: unknown) => e);
      expect(error).not.toBeInstanceOf(ZeroTrustPublicPathOverrideUnsupportedError);
      expect(String(error)).toContain('plan not enabled');
    });

    it('fails closed with manual instructions when Cloudflare rejects overrides with HTTP 400', async () => {
      const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/apps') && !init?.method) {
          return envelope([]);
        }
        if (url.pathname.endsWith('/apps') && init?.method === 'POST') {
          return new Response(
            JSON.stringify({
              success: false,
              errors: [
                {
                  code: 12_130,
                  message: 'access.api.error.invalid_request: overrides not enabled',
                },
              ],
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
        throw new Error(`unexpected ${init?.method ?? 'GET'} ${url.pathname}`);
      });
      const client = new ZeroTrustCloudflareClient('account-1', 'secret', fetcher);

      const error = await client.ensureApplication(overrideSpec).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ZeroTrustPublicPathOverrideUnsupportedError);
      expect(String(error)).toContain('rejected the public path override');
      expect(String(error)).toContain('Manage public paths');
    });

    it('probes dispatch /health with X-Void-Platform-Probe and redirect: manual', async () => {
      const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        expect(String(input)).toBe('https://void-platform-health.apps.example.com/health');
        expect(init?.redirect).toBe('manual');
        expect(new Headers(init?.headers).get('X-Void-Platform-Probe')).toBe('probe-secret');
        return Response.json({ ok: true, installationId: 'inst-1' });
      });
      const client = new ZeroTrustCloudflareClient('account-1', 'secret', fetcher);
      await expect(
        client.probeDispatchHealth(
          'void-platform-health.apps.example.com',
          'probe-secret',
          'inst-1',
        ),
      ).resolves.toBeUndefined();

      const blocked = vi.fn(async () => new Response(null, { status: 302 }));
      const blockedClient = new ZeroTrustCloudflareClient('account-1', 'secret', blocked);
      await expect(
        blockedClient.probeDispatchHealth(
          'void-platform-health.apps.example.com',
          'probe-secret',
          'inst-1',
          { retryDelaysMs: [0, 0] },
        ),
      ).rejects.toThrow('HTTP 302');
      expect(blocked).toHaveBeenCalledTimes(3);

      // Retries transient 403 propagation lag and succeeds when the override takes effect.
      let attempt = 0;
      const eventual = vi.fn(async () => {
        attempt += 1;
        return attempt < 3
          ? new Response('Default-Deny', { status: 403 })
          : Response.json({ ok: true, installationId: 'inst-1' });
      });
      const eventualClient = new ZeroTrustCloudflareClient('account-1', 'secret', eventual);
      await expect(
        eventualClient.probeDispatchHealth(
          'void-platform-health.apps.example.com',
          'probe-secret',
          'inst-1',
          { retryDelaysMs: [0, 0, 0] },
        ),
      ).resolves.toBeUndefined();
      expect(eventual).toHaveBeenCalledTimes(3);

      // Missing installationId must be rejected when expectedInstallationId is provided.
      const missingId = vi.fn(async () => Response.json({ ok: true }));
      const missingIdClient = new ZeroTrustCloudflareClient('account-1', 'secret', missingId);
      await expect(
        missingIdClient.probeDispatchHealth(
          'void-platform-health.apps.example.com',
          'probe-secret',
          'inst-1',
          { retryDelaysMs: [] },
        ),
      ).rejects.toThrow('did not match this installation');
    });
  });
});
