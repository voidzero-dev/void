import {
  PlatformAccessClient,
  platformAccessPublicDestinations,
} from '../../src/cli/platform-access-provision.ts';
import { PlatformCloudflareApiError } from '../../src/cli/platform-cloudflare.ts';

type RecordValue = Record<string, unknown>;
export function platformAccessFixture(): {
  client: PlatformAccessClient;
  transport: { request: <T>(path: string, init?: RequestInit) => Promise<T> };
  calls: Array<{ method: string; path: string; body?: RecordValue }>;
  apps: Map<string, RecordValue>;
  tokens: Map<string, RecordValue>;
  identityProviders: Array<RecordValue>;
  policy: RecordValue;
  /** The Access organization; set deny_unmatched_requests for Default-Deny. */
  organization: RecordValue;
  loseNextApplicationResponse: () => void;
  /** Reject the next application create with this HTTP status, as Cloudflare would. */
  rejectNextApplication: (status: number) => void;
  /** Fail the DELETE of one application with this HTTP status, leaving it in place. */
  failDelete: (id: string, status: number) => void;
  /** Run once just before the next application create, as a concurrent change would. */
  beforeNextApplication: (change: () => void) => void;
} {
  const apps = new Map<string, RecordValue>();
  const tokens = new Map<string, RecordValue>();
  const identityProviders: Array<RecordValue> = [
    { id: 'company-idp', type: 'okta', name: 'Company SSO' },
  ];
  const policy: RecordValue = {
    id: 'employees',
    name: 'Employees and managed devices',
    decision: 'allow',
    include: [{ email_domain: { domain: 'example.com' } }],
    require: [{ device_posture: { integration_uid: 'managed-devices' } }],
  };
  const organization: RecordValue = { auth_domain: 'company.cloudflareaccess.com' };
  const calls: Array<{ method: string; path: string; body?: RecordValue }> = [];
  let loseApplicationResponse = false;
  let rejectApplication: number | undefined;
  const failedDeletes = new Map<string, number>();
  let beforeApplication: (() => void) | undefined;
  let sequence = 0;
  const transport = {
    request: async <T>(path: string, init?: RequestInit): Promise<T> => {
      const target = path.split('?')[0].replace('/accounts/account/access/', '');
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as RecordValue) : undefined;
      calls.push({ method, path: target, body });
      let result: unknown;
      if (target === 'organizations') {
        result = organization;
      } else if (target === 'identity_providers') {
        result = identityProviders;
      } else if (target === 'policies') {
        result = [policy];
      } else if (target === 'policies/employees') {
        result = policy;
      } else if (target === 'apps' && method === 'GET') {
        result = [...apps.values()];
      } else if (target === 'service_tokens' && method === 'GET') {
        result = [...tokens.values()];
      } else if (target === 'service_tokens' && method === 'POST') {
        const token = {
          ...body,
          id: `token-${++sequence}`,
          client_id: 'ci.access',
          client_secret: 'service-secret',
        };
        tokens.set(token.id, token);
        result = token;
      } else if (target === 'apps' && method === 'POST') {
        const change = beforeApplication;
        beforeApplication = undefined;
        change?.();
        if (rejectApplication) {
          const status = rejectApplication;
          rejectApplication = undefined;
          throw new PlatformCloudflareApiError('Cloudflare API error: rejected', status);
        }
        // Cloudflare allows one application per public hostname and path.
        const requested = platformAccessPublicDestinations(body ?? {});
        if (
          [...apps.values()].some((app) =>
            platformAccessPublicDestinations(app).some((entry) => requested.includes(entry)),
          )
        ) {
          throw new PlatformCloudflareApiError(
            'Cloudflare API error: access.api.error.application_already_exists',
            409,
          );
        }
        const id = `app-${++sequence}`;
        const app: RecordValue = { ...body, id, aud: `${id}-audience` };
        const oidc = app.saas_app as RecordValue | undefined;
        if (oidc) {
          app.saas_app = { ...oidc, client_id: `${id}-client`, client_secret: 'oidc-secret' };
        }
        apps.set(id, app);
        if (loseApplicationResponse) {
          loseApplicationResponse = false;
          throw new Error('response lost');
        }
        result = app;
      } else if (target.startsWith('apps/') && target.endsWith('/policies')) {
        const app = apps.get(target.split('/')[1]);
        if (!app) {
          throw new PlatformCloudflareApiError(`Unknown Access application: ${target}`, 404, path);
        }
        result = (app.policies as Array<RecordValue>).map((entry, index) =>
          entry.id === 'employees' ? policy : { id: `inline-${index}`, ...entry },
        );
      } else if (target.startsWith('apps/') && method === 'DELETE') {
        const failure = failedDeletes.get(target.slice(5));
        if (failure) {
          throw new PlatformCloudflareApiError('Cloudflare API error: delete failed', failure);
        }
        if (!apps.delete(target.slice(5))) {
          throw new PlatformCloudflareApiError('Cloudflare API error: not found', 404);
        }
        result = { id: target.slice(5) };
      } else if (target.startsWith('apps/')) {
        const app = structuredClone(apps.get(target.slice(5)));
        if (!app) {
          throw new PlatformCloudflareApiError(`Unknown Access application: ${target}`, 404, path);
        }
        if (app.saas_app) {
          delete (app.saas_app as RecordValue).client_secret;
        }
        result = app;
      } else {
        throw new Error(`Unexpected request ${method} ${target}`);
      }
      return structuredClone(result) as T;
    },
  };
  const client = new PlatformAccessClient(transport, 'account');
  return {
    client,
    transport,
    calls,
    apps,
    tokens,
    identityProviders,
    policy,
    organization,
    loseNextApplicationResponse() {
      loseApplicationResponse = true;
    },
    rejectNextApplication(status) {
      rejectApplication = status;
    },
    failDelete(id, status) {
      failedDeletes.set(id, status);
    },
    beforeNextApplication(change) {
      beforeApplication = change;
    },
  };
}
