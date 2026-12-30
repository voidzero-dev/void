import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { PlatformApiError, PlatformClient, parsePlatformErrorBody } from '../../src/cli/client.ts';
import { formatStreamDeployError } from '../../src/cli/deploy-errors.ts';
import { withPlatformDiscovery } from '../helpers/platform-discovery.ts';

vi.mock('../../src/cli/cf-access.ts', () => ({
  ensurePlatformAccessToken: vi.fn(),
  isCloudflareAccessChallenge: () => false,
}));
afterEach(() => vi.unstubAllGlobals());
const client = () => new PlatformClient('test-token', { apiUrl: 'https://api.example.test' });
const project = 'project_1';
const collaborator = 'collaborator, admin, or owner';
const admin = 'admin or owner';
const owner = 'Only the project owner';
const reader = 'project membership (reader or higher)';

describe('PlatformClient permission errors', () => {
  const asset = { blake3: 'aabbccdd', md5: '11223344', size: 17, contentType: 'text/plain' };
  const cases: Array<[string, (client: PlatformClient) => Promise<unknown>, string]> = [
    ['list secrets', (c) => c.listSecrets(project), collaborator],
    ['set secret', (c) => c.setSecret(project, 'NAME', 'private-value'), collaborator],
    ['delete secret', (c) => c.deleteSecret(project, 'NAME'), collaborator],
    ['add domain', (c) => c.addDomain(project, 'example.test'), admin],
    ['remove domain', (c) => c.removeDomain(project, 'domain_1'), admin],
    ['list domains', (c) => c.listDomains(project), reader],
    ['domain status', (c) => c.getDomainStatus(project, 'domain_1'), reader],
    ['provision database', (c) => c.provisionDatabase(project, 'postgres://private'), collaborator],
    ['database URL write', (c) => c.setDatabaseUrl(project, 'postgres://private'), collaborator],
    ['database URL read', (c) => c.getDatabaseUrl(project), owner],
    ['migration status', (c) => c.getMigrationStatus(project), reader],
    ['migrate', (c) => c.applyRemoteMigrations(project, [], [], 'DB'), collaborator],
    ['rename migrations', (c) => c.renameMigrations(project, []), collaborator],
    ['rollback', (c) => c.rollback(project, 'deploy_1'), collaborator],
    ['cancel', (c) => c.cancelDeployment(project, 'deploy_1'), collaborator],
    ['purge', (c) => c.purgeCache(project), collaborator],
    ['upload URLs', (c) => c.requestUploadUrls(project, [asset]), collaborator],
    ['prerender credential', (c) => c.createPrerenderToken(project), collaborator],
    ['team roster', (c) => c.listProjectMembers(project), reader],
    ['team invitation list', (c) => c.listProjectInvitations(project), admin],
    ['team invite', (c) => c.inviteProjectMember(project, 'target@example.test', 'reader'), admin],
    ['team role', (c) => c.updateProjectMemberRole(project, 'user_1', 'reader'), admin],
    ['team remove', (c) => c.removeProjectMember(project, 'user_1'), admin],
    ['team revoke', (c) => c.revokeProjectInvitation(project, 'invitation_1'), admin],
    ['token list', (c) => c.listProjectTokens(project), owner],
    ['token create', (c) => c.createProjectToken(project, {}), owner],
    ['token renew', (c) => c.renewProjectToken(project, 'token_1'), owner],
    ['token revoke', (c) => c.revokeProjectToken(project, 'token_1'), owner],
    ['project delete', (c) => c.deleteProject(project), owner],
    ['deployments', (c) => c.listDeployments(project), reader],
    ['resources', (c) => c.getResources(project), reader],
    ['builds', (c) => c.listBuilds(project), reader],
    ['build logs', (c) => c.getBuildLogs(project, 'build_1'), reader],
    ['GitHub status', (c) => c.getGithubConnection(project), reader],
    [
      'GitHub connect',
      (c) =>
        c.connectGithub(project, {
          installationId: '1',
          repoFullName: 'owner/repo',
          branch: 'main',
        }),
      admin,
    ],
    ['GitHub update', (c) => c.updateGithubConnection(project, { branch: 'main' }), admin],
    ['GitHub disconnect', (c) => c.deleteGithubConnection(project), admin],
    ['email usage', (c) => c.getEmailUsage(project), reader],
    ['email destination add', (c) => c.addEmailDestination(project, 'target@example.test'), admin],
    ['email domain removal', (c) => c.removeEmailDomain(project, 'example.test'), admin],
    ['Zero Trust status', (c) => c.getProjectZeroTrust(project), reader],
    ['Zero Trust update', (c) => c.setProjectZeroTrust(project, true), admin],
    ['Zero Trust reconcile', (c) => c.reconcileProjectZeroTrust(project), admin],
  ];
  it.each(cases)(
    'explains required access for %s on older APIs',
    async (_name, operation, requirement) => {
      const body = JSON.stringify({ error: 'forbidden' });
      const fetch = vi.fn(async () => new Response(body, { status: 403 }));
      vi.stubGlobal('fetch', withPlatformDiscovery(fetch));
      const error = await operation(client()).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(PlatformApiError);
      expect(error).toMatchObject({ status: 403, code: 'forbidden', body });
      expect((error as Error).message).toContain(requirement);
      expect((error as Error).message).toMatch(/Failed|failed/);
      expect((error as Error).message).not.toMatch(/\{"|auth logout|private-value|postgres:\/\//);
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it('prefers the server explanation without claiming the current role', async () => {
    const body = JSON.stringify({
      error: 'forbidden',
      message: 'This deployment token cannot read secrets. Use your platform login.',
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status: 403 })),
    );
    const error = await client()
      .listSecrets(project)
      .catch((error: unknown) => error);
    expect(error).toMatchObject({ status: 403, code: 'forbidden', body });
    expect((error as Error).message).toContain('Failed to list secrets');
    expect((error as Error).message).toContain('Use your platform login.');
    expect((error as Error).message).not.toContain('collaborator');
  });

  it('keeps account and repository denials distinct from project role requirements', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ error: 'repository access revoked' }, { status: 403 })),
    );
    await expect(
      client().connectGithub(project, {
        installationId: '1',
        repoFullName: 'owner/repo',
        branch: 'main',
      }),
    ).rejects.toThrow('repository access revoked');
    await expect(client().listGithubInstallations()).rejects.not.toThrow('admin or owner');
  });

  // An older platform sends the sentence; the client reads the same code from it.
  it.each([
    ['account_suspended', 'account_suspended'],
    ['account suspended', 'account_suspended'],
    ['project_owner_suspended', 'project_owner_suspended'],
    ['project owner suspended', 'project_owner_suspended'],
  ])('explains %s without changing accounts', (sent, code) => {
    const error = new PlatformApiError(
      'Failed to list secrets',
      403,
      JSON.stringify({ error: sent }),
      'configure',
    );
    expect(error.message).toContain('platform administrator');
    expect(error.message).not.toMatch(/collaborator|auth logout/);
    expect(error.code).toBe(code);
  });

  it('retains opaque denial bodies for diagnostics without dumping HTML', () => {
    const body = '<html>Cloudflare Access denied</html>';
    const error = new PlatformApiError('Read failed', 403, body, 'read');
    expect(error.body).toBe(body);
    expect(error.message).toContain('access gateway');
    expect(error.message).not.toMatch(/<html>|reader|collaborator/);
    expect(formatStreamDeployError(error, null).message).not.toContain('<html>');
  });

  it.each(['', '{}', '[]', '{"message":{}}', '{"message":"","error":42}', '{malformed'])(
    'explains an empty/malformed denial without raw JSON: %s',
    (body) => {
      const error = new PlatformApiError('Read failed', 403, body, 'read');
      expect(error.body).toBe(body);
      expect(error.message).toContain('confirm your access');
      expect(error.message).not.toMatch(/[{}]|\[\]|undefined|\[object Object\]/);
    },
  );

  it('keeps useful provider text and rejects invalid error field types', () => {
    const provider = 'Access policy requires a service token.';
    expect(new PlatformApiError('Read failed', 403, provider, 'read').message).toContain(provider);
    expect(parsePlatformErrorBody('[]')).toBeNull();
    const malformed = new PlatformApiError(
      'Read failed',
      403,
      '{"message":{"private":"value"},"error":42}',
    );
    expect(malformed.code).toBeUndefined();
    expect(malformed.message).not.toContain('[object Object]');
  });

  it.each([
    [{ error: 'forbidden', message: '<html>upstream login</html>' }, 'forbidden'],
    [{ error: 'forbidden', message: '{"error":"upstream"}' }, 'forbidden'],
    [{ error: '<h1>Denied</h1>', message: [] }, undefined],
    [{ error: '{"error":"upstream"}', message: '["denied"]' }, undefined],
  ])('never renders nested markup or JSON error fields: %j', (payload, code) => {
    const body = JSON.stringify(payload);
    const error = new PlatformApiError('Read failed', 403, body);
    expect(error.body).toBe(body);
    expect(error.code).toBe(code);
    expect(error.message).not.toMatch(/[<>[\]{}]/);
  });

  it('removes terminal escape sequences from server and provider explanations', () => {
    const server = new PlatformApiError(
      'Read failed',
      403,
      JSON.stringify({
        error: 'forbidden',
        message: '\u001b[31mAsk the owner for access.\u001b[0m',
      }),
    );
    const provider = new PlatformApiError(
      'Read failed',
      403,
      '\u001b[31mA gateway service token is required.\u001b[0m',
    );
    expect(server.message).toContain('Ask the owner for access.');
    expect(provider.message).toContain('gateway service token');
    expect(server.message + provider.message).not.toContain('\u001b');
  });

  it.each([
    [401, 'session revoked; sign in again', 'session_revoked', 'void connect'],
    [401, 'user not found', 'user_not_found', 'active account'],
    [401, 'deploy credential revoked or expired', 'deploy_credential_revoked', 'project owner'],
    [403, 'deploy token build is no longer active', 'deploy_build_inactive', 'Start a new build'],
    [403, 'github_identity_required', 'github_identity_required', 'void github link'],
    [
      403,
      'connect_authorization_required',
      'connect_authorization_required',
      'interactive terminal',
    ],
    [403, 'invalid connect grant', 'invalid_connect_grant', 'void github connect'],
  ])('gives recovery for legacy %s %s', (status, sent, code, recovery) => {
    const error = new PlatformApiError('Request failed', status, JSON.stringify({ error: sent }));
    expect(error.code).toBe(code);
    expect(error.message).toContain(recovery);
    expect(error.message).not.toContain('auth logout');
  });

  it.each([
    ['invalid or expired token', 'invalid_token'],
    ['unauthorized', 'unauthorized'],
    ['missing token', 'unauthorized'],
  ])('explains recovery for legacy 401 %s', (sent, code) => {
    const error = new PlatformApiError('Read failed', 401, JSON.stringify({ error: sent }));
    expect(error.code).toBe(code);
    expect(error.message).toContain('void connect <platform-url>');
    expect(error.message).toContain('VOID_TOKEN');
    expect(error.message).not.toContain('auth logout');
  });

  it.each(['', '<html>Login required</html>', '{"message":{}}'])(
    'explains opaque 401 without misdiagnosing a role: %s',
    (body) => {
      const error = new PlatformApiError('Read failed', 401, body, 'read');
      expect(error.message).toContain('credentials');
      expect(error.message).not.toMatch(/<html>|reader|admin|\{"/);
      expect(error.status).toBe(401);
    },
  );

  it('preserves useful server messages and metadata through deploy formatting', () => {
    const body = JSON.stringify({
      error: 'forbidden',
      message: 'Deploying requires collaborator access. Ask a project admin to update your access.',
    });
    const original = new PlatformApiError('Deploy failed', 403, body, 'deploy');
    const formatted = formatStreamDeployError(original, 'deploy_1', '/tmp/void.log');
    expect(formatted).toBe(original);
    expect(formatted).toMatchObject({ code: 'forbidden', status: 403, body });
    expect(formatted.message).toContain('Ask a project admin');
    expect(formatted.message).toContain('Deployment: deploy_1');
    expect(formatted.message).toContain('Detailed log: /tmp/void.log');
  });
});

describe('deploy preflight rejections', () => {
  const assets = { '/index.html': { hash: 'hash', size: 1 } };
  it.each([
    [403, { error: 'forbidden' }, 'forbidden'],
    [403, { error: 'project_owner_suspended' }, 'project_owner_suspended'],
    [403, { error: 'project owner suspended' }, 'project_owner_suspended'],
    [401, { error: 'invalid or expired token' }, 'invalid_token'],
    [426, { error: 'cli_outdated', message: 'Upgrade the CLI.' }, 'cli_outdated'],
  ])('stops after an explicit HTTP %s rejection: %j', async (status, body, code) => {
    const fetch = vi.fn(async () => Response.json(body, { status }));
    vi.stubGlobal('fetch', withPlatformDiscovery(fetch));
    await expect(client().preflight(project, assets)).rejects.toMatchObject({ status, code });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('asks again with segments when the platform refuses per-asset uploads', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          { error: 'cli_outdated', reason: 'asset_segments_required', message: 'Upgrade.' },
          { status: 426 },
        ),
      )
      .mockResolvedValueOnce(Response.json({ needed: [], total: 1, skipped: 1 }));
    vi.stubGlobal('fetch', withPlatformDiscovery(fetch));
    const platform = client();

    await expect(platform.preflight(project, assets)).resolves.toEqual({
      needed: [],
      total: 1,
      skipped: 1,
    });
    const [, retry] = fetch.mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(retry.body as string)).toMatchObject({ assetSegments: true });
    await expect(platform.supportsAssetSegments()).resolves.toBe(true);
  });

  it.each([404, 500])('retains the optional optimization fallback for HTTP %s', async (status) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('unsupported or unavailable', { status })),
    );
    await expect(client().preflight(project, assets)).resolves.toEqual({
      needed: ['/index.html'],
      total: 1,
      skipped: 0,
    });
  });
  it('retains the fallback for opaque provider responses and network errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response('<html>provider response</html>', { status: 403 }))
        .mockRejectedValueOnce(new TypeError('fetch failed')),
    );
    await expect(client().preflight(project, assets)).resolves.toMatchObject({ skipped: 0 });
    await expect(client().preflight(project, assets)).resolves.toMatchObject({ skipped: 0 });
  });
});

describe('platform busy reads', () => {
  const busy = (retryAfterSeconds?: number, error = 'platform_busy') =>
    Response.json(
      {
        error,
        message: 'The platform is busy right now. Try again in about 5 minutes.',
        ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
      },
      { status: 503 },
    );
  const cases: Array<[string, (client: PlatformClient) => Promise<unknown>]> = [
    ['logs', (c) => c.getLogs(project, '1h')],
    ['requests', (c) => c.getRequests(project, '1h')],
    ['domain', (c) => c.getDomainStatus(project, 'domain_1')],
    ['db', (c) => c.getMigrationStatus(project)],
  ];
  it.each(cases)('tells %s readers to wait and try again', async (prefix, operation) => {
    vi.stubGlobal('fetch', withPlatformDiscovery(vi.fn(async () => busy(250))));
    const error = await operation(client()).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(PlatformApiError);
    expect(error).toMatchObject({ status: 503, code: 'platform_busy' });
    expect((error as Error).message).toBe(
      `${prefix}: The platform is busy right now. Try again in about 5 minutes.`,
    );
  });

  it('reads the busy sentence an older platform sends', async () => {
    vi.stubGlobal('fetch', withPlatformDiscovery(vi.fn(async () => busy(250, 'platform busy'))));
    await expect(client().getLogs(project, '1h')).rejects.toMatchObject({
      status: 503,
      code: 'platform_busy',
      message: 'logs: The platform is busy right now. Try again in about 5 minutes.',
    });
  });

  it('rounds a short wait to a minute and says a few minutes without a number', async () => {
    vi.stubGlobal('fetch', withPlatformDiscovery(vi.fn(async () => busy(30))));
    await expect(client().getLogs(project, '1h')).rejects.toThrow(
      'logs: The platform is busy right now. Try again in about a minute.',
    );
    vi.stubGlobal('fetch', withPlatformDiscovery(vi.fn(async () => busy())));
    await expect(client().getLogs(project, '1h')).rejects.toThrow(
      'logs: The platform is busy right now. Try again in a few minutes.',
    );
  });

  it('keeps the usual message for any other 503', async () => {
    const body = JSON.stringify({ error: 'logs unavailable' });
    vi.stubGlobal(
      'fetch',
      withPlatformDiscovery(vi.fn(async () => new Response(body, { status: 503 }))),
    );
    const error = await client()
      .getLogs(project, '1h')
      .catch((error: unknown) => error);
    expect((error as Error).message).toBe('Failed to fetch logs (HTTP 503): logs unavailable');
  });
});
