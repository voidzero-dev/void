import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  bypassPolicy,
  publicAppManagementApplication,
  reusablePolicyReferences,
  ZeroTrustCloudflareClient,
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
    if (policyId && init?.method === 'GET') {
      return envelope(applications.get(policyId)?.policies ?? []);
    }
    const id = path.match(/\/apps\/([^/]+)$/)?.[1];
    if (path.endsWith('/apps') && init?.method === 'GET') {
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
    if (id && init?.method === 'GET') {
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
    });
    expect(requests).toEqual([
      'https://api.cloudflare.com/client/v4/accounts/account-1/access/organizations',
    ]);
  });

  it('validates the organization, selected identity providers, and reusable policies', async () => {
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      const path = new URL(input.toString()).pathname;
      if (path.endsWith('/organizations')) {
        return envelope({ auth_domain: 'company.cloudflareaccess.com' });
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
    ).resolves.toEqual({ teamDomain: 'https://company.cloudflareaccess.com' });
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
        ([input, init]) =>
          new URL(input.toString()).pathname.endsWith('/apps') && init?.method === 'GET',
      ),
    ).toHaveLength(1);
  });

  describe('HttpOnly Access cookie', () => {
    const spec = {
      name: 'void-installation-project-zero-trust',
      destinations: ['*.apps.example.com'],
      policies: reusablePolicyReferences(['policy-1']),
    };

    it('creates applications whose cookie page scripts cannot read', async () => {
      const { client, fetcher } = applicationFixture();
      await client.ensureApplication(spec);
      const create = fetcher.mock.calls.find(([, init]) => init?.method === 'POST');
      expect(JSON.parse(String(create?.[1]?.body))).toMatchObject({
        http_only_cookie_attribute: true,
      });
    });

    it('reports an application without it as drift, and reconcile turns it back on', async () => {
      const { applications, client, fetcher } = applicationFixture();
      const created = await client.ensureApplication(spec);
      // An installation upgraded from a release that never set the attribute, after someone
      // turned it off in the dashboard.
      applications.set(created.id, {
        ...applications.get(created.id),
        http_only_cookie_attribute: false,
      });
      await expect(client.inspectApplication(created, spec)).resolves.toEqual({
        present: true,
        drifted: true,
      });

      fetcher.mockClear();
      await client.ensureApplication(spec, { id: created.id, name: created.name });
      const update = fetcher.mock.calls.find(([, init]) => init?.method === 'PUT');
      expect(JSON.parse(String(update?.[1]?.body))).toMatchObject({
        http_only_cookie_attribute: true,
      });
      await expect(client.inspectApplication(created, spec)).resolves.toEqual({
        present: true,
        drifted: false,
      });
    });

    it('accepts an application that leaves the attribute at its default', async () => {
      const { applications, client } = applicationFixture();
      const created = await client.ensureApplication(spec);
      const { http_only_cookie_attribute: _omitted, ...defaulted } = applications.get(created.id)!;
      applications.set(created.id, defaulted);
      await expect(client.inspectApplication(created, spec)).resolves.toEqual({
        present: true,
        drifted: false,
      });
    });
  });

  describe('Managed OAuth', () => {
    const spec = {
      name: 'void-installation-protected-project',
      destinations: ['project.apps.example.com'],
      policies: reusablePolicyReferences(['policy-1']),
    };
    const lastBody = (fetcher: ReturnType<typeof applicationFixture>['fetcher']) =>
      JSON.parse(
        String(
          fetcher.mock.calls
            .filter(([, init]) => init?.method === 'PUT' || init?.method === 'POST')
            .at(-1)?.[1]?.body,
        ),
      ) as Record<string, unknown>;

    it('turns it on, reports a dashboard change as drift, and turns it off', async () => {
      const { applications, client, fetcher } = applicationFixture();
      const created = await client.ensureApplication({ ...spec, managedOAuth: true });
      expect(lastBody(fetcher).oauth_configuration).toMatchObject({
        enabled: true,
        dynamic_client_registration: { allow_any_on_localhost: true },
      });
      applications.set(created.id, {
        ...applications.get(created.id),
        oauth_configuration: { enabled: false },
      });
      await expect(
        client.inspectApplication(created, { ...spec, managedOAuth: true }),
      ).resolves.toMatchObject({ drifted: true });

      applications.set(created.id, {
        ...applications.get(created.id),
        oauth_configuration: { grant: { session_duration: '24h' } },
      });
      await client.ensureApplication({ ...spec, managedOAuth: false }, created);
      expect(lastBody(fetcher).oauth_configuration).toEqual({ enabled: false });
      await expect(
        client.inspectApplication(created, { ...spec, managedOAuth: false }),
      ).resolves.toMatchObject({ drifted: false });
    });

    it('leaves the setting alone on applications that do not manage it', async () => {
      const { applications, client, fetcher } = applicationFixture();
      const created = await client.ensureApplication(spec);
      expect(lastBody(fetcher)).not.toHaveProperty('oauth_configuration');
      applications.set(created.id, {
        ...applications.get(created.id),
        oauth_configuration: { enabled: true },
      });
      await expect(client.inspectApplication(created, spec)).resolves.toMatchObject({
        drifted: false,
      });
      await client.ensureApplication(spec, created);
      expect(applications.get(created.id)?.oauth_configuration).toEqual({ enabled: true });
    });
  });

  describe('SameSite Access cookie', () => {
    const spec = {
      name: 'void-installation-project-zero-trust',
      destinations: ['*.apps.example.com'],
      policies: reusablePolicyReferences(['policy-1']),
    };

    it.each([undefined, 'none', 'strict'])(
      'creates applications with lax, and reconcile repairs %s once',
      async (attribute) => {
        const { applications, client } = applicationFixture();
        const created = await client.ensureApplication(spec);
        expect(applications.get(created.id)).toMatchObject({ same_site_cookie_attribute: 'lax' });

        const { same_site_cookie_attribute: _lax, ...older } = applications.get(created.id)!;
        applications.set(created.id, {
          ...older,
          ...(attribute && { same_site_cookie_attribute: attribute }),
        });
        await expect(client.inspectApplication(created, spec)).resolves.toEqual({
          present: true,
          drifted: true,
        });

        await client.ensureApplication(spec, { id: created.id, name: created.name });
        const repaired = structuredClone(applications.get(created.id));
        expect(repaired).toMatchObject({ same_site_cookie_attribute: 'lax' });
        await expect(client.inspectApplication(created, spec)).resolves.toEqual({
          present: true,
          drifted: false,
        });
        await client.ensureApplication(spec, { id: created.id, name: created.name });
        expect(applications.get(created.id)).toEqual(repaired);
      },
    );

    it.each([
      ['Bypass', { ...spec, policies: bypassPolicy('Void project is public') }],
      ['Deny', publicAppManagementApplication(spec.name, 'dispatch.example.com/check')],
    ])('leaves a %s application, which nobody signs in to, as it is', async (_policy, open) => {
      const { applications, client } = applicationFixture();
      const created = await client.ensureApplication(open);
      expect(applications.get(created.id)).not.toHaveProperty('same_site_cookie_attribute');
      await expect(client.inspectApplication(created, open)).resolves.toEqual({
        present: true,
        drifted: false,
      });
    });
  });

  describe('public path override for /health', () => {
    const spec = {
      name: 'void-installation-project-zero-trust',
      destinations: ['*.apps.example.com'],
      publicHealthHostname: healthHostname,
      allowedIdentityProviderIds: ['idp-1'],
      policies: reusablePolicyReferences(['policy-1']),
    };
    const override = [{ behavior: 'public', path_pattern: '/health' }];

    it('adds it only to the exact health hostname and treats any other override as drift', async () => {
      const { applications, client } = applicationFixture();
      const created = await client.ensureApplication(spec);
      expect(created.destinations).toEqual(['*.apps.example.com']);
      expect(applications.get(created.id)?.destinations).toEqual([
        { type: 'public', uri: '*.apps.example.com' },
        { type: 'public', uri: healthHostname, overrides: override },
      ]);

      // On the wildcard, the override would exempt every project's /health.
      applications.set(created.id, {
        ...applications.get(created.id),
        destinations: [
          { type: 'public', uri: '*.apps.example.com', overrides: override },
          { type: 'public', uri: healthHostname },
        ],
      });
      await expect(client.inspectApplication(created, spec)).resolves.toEqual({
        present: true,
        drifted: true,
      });
    });

    it('fails when Cloudflare does not keep the override', async () => {
      const { fetcher } = applicationFixture();
      const stripping = new ZeroTrustCloudflareClient(
        'account-1',
        'secret',
        async (input, init) => {
          const response = await fetcher(input, init);
          if (init?.method !== 'POST') {
            return response;
          }
          const { result } = await response.json<{
            result: { destinations: Array<Record<string, unknown>> };
          }>();
          return envelope({
            ...result,
            destinations: result.destinations.map(
              ({ overrides: _overrides, ...destination }) => destination,
            ),
          });
        },
      );
      await expect(stripping.ensureApplication(spec)).rejects.toThrow(
        'Cloudflare Access did not retain the requested application configuration.',
      );
    });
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
      if (path.endsWith('/apps') && init?.method === 'GET') {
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
      if (path.endsWith('/apps') && init?.method === 'GET') {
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
      if (path.endsWith('/apps') && init?.method === 'GET') {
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
        expect(fetcher.mock.calls[0][1]?.method).toBe('GET');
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
          await expect(client.deleteApplication(created.id, spec.name)).resolves.toBeUndefined();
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
        expect(fetcher.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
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
          await expect(client.deleteApplication(created.id, spec.name)).resolves.toBeUndefined();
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
      if (url.pathname.endsWith('/apps') && init?.method === 'GET') {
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
    expect(fetcher.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });
});
