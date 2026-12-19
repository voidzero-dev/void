import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';
import { getPlatformCapabilities } from '../../src/capabilities.ts';
import worker, { app } from '../../src/index.ts';
import { PROJECT_PERMISSION_MESSAGES } from '../../src/project-access.ts';
import { projectMembers } from '../../src/schema.ts';
import type { ProjectRole } from '../../src/types.ts';
import { createTestProject, createTestUser, setupEnv, teardownEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';

type PermissionKey = keyof typeof PROJECT_PERMISSION_MESSAGES;

/**
 * The access every `/projects/:id…` route requires, keyed by its permission message.
 * A route added without an entry fails the coverage check, so each one declares
 * its capability here. `unchecked` routes answer a nonmember without a project
 * access denial, for example because they authorize with their own credential.
 */
const PROJECT_ROUTE_CAPABILITIES: Record<string, PermissionKey | 'unchecked'> = {
  'DELETE /projects/:id': 'delete',
  'DELETE /projects/:id/domains/:domainId': 'settings',
  'DELETE /projects/:id/email/destinations/:destId': 'settings',
  'DELETE /projects/:id/email/domains/:domain': 'settings',
  'DELETE /projects/:id/github': 'settings',
  'DELETE /projects/:id/invitations/:invitationId': 'members',
  'DELETE /projects/:id/members/:userId': 'members',
  'DELETE /projects/:id/reports/:rid': 'settings',
  'DELETE /projects/:id/secrets/:name': 'configure',
  'DELETE /projects/:projectId/tokens/:credentialId': 'tokens',
  'GET /projects/:id': 'read',
  'GET /projects/:id/analytics': 'read',
  'GET /projects/:id/analytics/breakdown': 'read',
  'GET /projects/:id/builds': 'read',
  'GET /projects/:id/builds/:buildId/logs': 'read',
  'GET /projects/:id/database-url': 'configure',
  'GET /projects/:id/deployments': 'read',
  'GET /projects/:id/deployments/:deploymentId/events': 'read',
  'GET /projects/:id/domains': 'read',
  'GET /projects/:id/domains/:domainId': 'read',
  'GET /projects/:id/email/destinations': 'settings',
  'GET /projects/:id/email/domains': 'read',
  'GET /projects/:id/email/domains/:domain': 'read',
  'GET /projects/:id/email/logs': 'read',
  'GET /projects/:id/email/operations/:operationId': 'read',
  'GET /projects/:id/email/settings': 'read',
  'GET /projects/:id/email/usage': 'read',
  'GET /projects/:id/github': 'read',
  'GET /projects/:id/invitations': 'members',
  'GET /projects/:id/logs': 'read',
  'GET /projects/:id/members': 'read',
  'GET /projects/:id/migrations': 'read',
  'GET /projects/:id/reports': 'read',
  'GET /projects/:id/reports/:rid': 'read',
  'GET /projects/:id/reports/:rid/runs': 'read',
  'GET /projects/:id/reports/:rid/runs/:runId': 'read',
  'GET /projects/:id/reports/:rid/runs/latest': 'read',
  'GET /projects/:id/requests': 'read',
  'GET /projects/:id/resources': 'read',
  'GET /projects/:id/secrets': 'configure',
  'GET /projects/:id/security': 'read',
  'GET /projects/:id/security/checks/:checkId': 'deploy',
  'GET /projects/:id/security/findings': 'read',
  'GET /projects/:id/security/findings/:fid': 'read',
  'GET /projects/:id/security/scans': 'deploy',
  'GET /projects/:id/usage': 'read',
  'GET /projects/:id/zero-trust': 'read',
  'GET /projects/:projectId/tokens': 'tokens',
  'PATCH /projects/:id/github': 'settings',
  'PATCH /projects/:id/members/:userId': 'members',
  'PATCH /projects/:id/reports/:rid': 'settings',
  'POST /projects/:id/database': 'configure',
  'POST /projects/:id/deploy': 'deploy',
  'POST /projects/:id/deploy/preflight': 'deploy',
  'POST /projects/:id/deploy/upload-urls': 'deploy',
  'POST /projects/:id/deploy/worker-upload-urls': 'deploy',
  'POST /projects/:id/deployments/:deploymentId/cancel': 'deploy',
  'POST /projects/:id/domains': 'settings',
  'POST /projects/:id/email/destinations': 'settings',
  'POST /projects/:id/email/domains': 'settings',
  'POST /projects/:id/email/domains/:domain/rotate-secret': 'settings',
  'POST /projects/:id/email/domains/:domain/sync': 'settings',
  'POST /projects/:id/github': 'settings',
  'POST /projects/:id/invitations': 'members',
  'POST /projects/:id/invitations/:invitationId/resend': 'members',
  'POST /projects/:id/leave': 'read',
  'POST /projects/:id/migrations/apply': 'configure',
  'POST /projects/:id/migrations/rename': 'configure',
  'POST /projects/:id/prerender-token': 'deploy',
  'POST /projects/:id/reports': 'settings',
  'POST /projects/:id/reports/:rid/pause': 'settings',
  'POST /projects/:id/reports/:rid/preview': 'settings',
  'POST /projects/:id/reports/:rid/resume': 'settings',
  'POST /projects/:id/reports/:rid/submit': 'settings',
  'POST /projects/:id/reports/check': 'settings',
  'POST /projects/:id/revalidate': 'deploy',
  'POST /projects/:id/rollback': 'deploy',
  'POST /projects/:id/security/checks': 'deploy',
  'POST /projects/:id/security/checks/:checkId/start': 'deploy',
  'POST /projects/:id/security/findings/:fid/comments': 'configure',
  'POST /projects/:id/security/findings/:fid/reopen': 'settings',
  'POST /projects/:id/security/findings/:fid/resolve': 'settings',
  'POST /projects/:id/security/findings/:fid/severity': 'settings',
  'POST /projects/:id/security/page-link': 'read',
  'POST /projects/:id/security/scans': 'settings',
  'POST /projects/:id/zero-trust/public-request/bypass': 'settings',
  'POST /projects/:id/zero-trust/reconcile': 'settings',
  'POST /projects/:projectId/tokens': 'tokens',
  'POST /projects/:projectId/tokens/:credentialId/renew': 'tokens',
  'PUT /projects/:id/analytics/people': 'settings',
  'PUT /projects/:id/analytics/settings': 'settings',
  'PUT /projects/:id/database-url': 'configure',
  'PUT /projects/:id/email/alias': 'settings',
  'PUT /projects/:id/flags/:key': 'configure',
  'PUT /projects/:id/secrets/:name': 'configure',
  'PUT /projects/:id/security/budget': 'settings',
  'PUT /projects/:id/security/model': 'settings',
  'PUT /projects/:id/zero-trust': 'settings',
};

/** Routes that pass their capability check and then admit only the owner. */
const OWNER_ONLY_AFTER_ACCESS: Record<string, PermissionKey> = {
  'GET /projects/:id/database-url': 'database-url',
  'PUT /projects/:id/email/alias': 'email-alias',
};

/** The lowest role each permission admits, and the role just below it. */
const ROLE_BOUNDARY = {
  read: { allowed: 'reader', denied: null },
  deploy: { allowed: 'collaborator', denied: 'reader' },
  configure: { allowed: 'collaborator', denied: 'reader' },
  settings: { allowed: 'admin', denied: 'collaborator' },
  members: { allowed: 'admin', denied: 'collaborator' },
  delete: { allowed: 'owner', denied: 'admin' },
  tokens: { allowed: 'owner', denied: 'admin' },
  'database-url': { allowed: 'owner', denied: 'admin' },
  'email-alias': { allowed: 'owner', denied: 'admin' },
} as const satisfies Partial<
  Record<PermissionKey, { allowed: ProjectRole; denied: Exclude<ProjectRole, 'owner'> | null }>
>;

const MESSAGE_KEYS = new Map<string, PermissionKey>(
  Object.entries(PROJECT_PERMISSION_MESSAGES).map(([key, message]) => [
    message,
    key as PermissionKey,
  ]),
);

function projectRoutes(): Array<string> {
  const routes = new Set<string>();
  for (const route of app.routes) {
    if (route.method !== 'ALL' && /^\/projects\/:(?:id|projectId)(?:\/|$)/.test(route.path)) {
      routes.add(`${route.method} ${route.path}`);
    }
  }
  return [...routes].sort();
}

let env: TestEnv;
let users: Record<ProjectRole | 'nonmember', { id: string; jwt: string }>;

beforeAll(async () => {
  // Every capability is on, so each route reaches its access check.
  const capabilities = Object.fromEntries(
    Object.keys(getPlatformCapabilities({})).map((name) => [name, true]),
  );
  env = { ...(await setupEnv()), PLATFORM_CAPABILITIES: JSON.stringify(capabilities) };
  users = {
    owner: await createTestUser(env.db, 'route-owner'),
    admin: await createTestUser(env.db, 'route-admin'),
    collaborator: await createTestUser(env.db, 'route-collaborator'),
    reader: await createTestUser(env.db, 'route-reader'),
    nonmember: await createTestUser(env.db, 'route-nonmember'),
  };
  // A denied request must stop before any provider call; an admitted one may fail later.
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('provider unavailable', { status: 503 })),
  );
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await teardownEnv();
});

async function seedProject(): Promise<string> {
  const project = await createTestProject(env.db, users.owner.id);
  await env.db.insert(projectMembers).values(
    (['admin', 'collaborator', 'reader'] as const).map((role) => ({
      project_id: project.id,
      user_id: users[role].id,
      role,
      added_by_user_id: users.owner.id,
    })),
  );
  return project.id;
}

/** The permission a role was denied on `route`, or null when access let it through. */
async function deniedPermission(
  route: string,
  projectId: string,
  role: keyof typeof users,
): Promise<PermissionKey | null> {
  const [method, pattern] = route.split(' ');
  const path = pattern
    .replace(/:(?:id|projectId)\b/, projectId)
    // Uppercase names pass secret and flag name validation, so the access check decides.
    .replaceAll(/:[A-Za-z]+/g, 'VOID_PROBE');
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 5000);
  try {
    const response = await Promise.race([
      worker.fetch(
        new Request(`http://localhost${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${users[role].jwt}`,
            'Content-Type': 'application/json',
          },
          ...(method === 'GET' || method === 'HEAD'
            ? {}
            : { body: JSON.stringify({ value: 'probe' }) }),
          signal: abort.signal,
        }),
        env,
      ),
      // A route that starts streaming has passed its access check.
      new Promise<null>((resolve) => {
        abort.signal.addEventListener('abort', () => resolve(null));
      }),
    ]);
    if (response?.status !== 403) {
      await response?.body?.cancel();
      return null;
    }
    const body = await response.json<{ message?: string }>();
    return MESSAGE_KEYS.get(body.message ?? '') ?? null;
  } finally {
    clearTimeout(timer);
  }
}

describe('project route capabilities', () => {
  it('lists every project route', () => {
    expect(Object.keys(PROJECT_ROUTE_CAPABILITIES).sort()).toEqual(projectRoutes());
  });

  it.each(projectRoutes())('%s keeps its capability', { timeout: 30_000 }, async (route) => {
    const projectId = await seedProject();
    const permission = (await deniedPermission(route, projectId, 'nonmember')) ?? 'unchecked';
    expect(permission).toBe(PROJECT_ROUTE_CAPABILITIES[route]);
    if (permission === 'unchecked' || !(permission in ROLE_BOUNDARY)) {
      return;
    }
    const boundary = ROLE_BOUNDARY[permission as keyof typeof ROLE_BOUNDARY];
    if (boundary.denied) {
      expect(await deniedPermission(route, projectId, boundary.denied)).toBe(permission);
    }
    const ownerOnly = OWNER_ONLY_AFTER_ACCESS[route];
    expect(await deniedPermission(route, projectId, boundary.allowed)).toBe(ownerOnly ?? null);
    if (ownerOnly) {
      expect(await deniedPermission(route, projectId, 'owner')).toBeNull();
    }
  });
});
