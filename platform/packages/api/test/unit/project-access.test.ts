import { describe, expect, it } from 'vite-plus/test';
import type { Db } from '../../src/db.ts';
import {
  hasProjectCapability,
  ProjectAccessDeniedError,
  requireProjectCapability,
  roleLosesDeployCapability,
} from '../../src/project-access.ts';
import { securityDetailLevel } from '../../src/security/project-view.ts';
import type { ProjectCapability, ProjectRole } from '../../src/types.ts';

describe('roleLosesDeployCapability', () => {
  const previousRoles: ReadonlyArray<ProjectRole> = ['reader', 'collaborator', 'admin', 'owner'];
  const nextRoles: ReadonlyArray<ProjectRole | null> = [null, 'reader', 'collaborator', 'admin'];
  const cases = previousRoles.flatMap((previous) =>
    nextRoles.map((next) => ({
      previous,
      next,
      loses: previous !== 'reader' && (next === null || next === 'reader'),
    })),
  );

  it.each(cases)('$previous -> $next: $loses', ({ previous, next, loses }) => {
    expect(roleLosesDeployCapability(previous, next)).toBe(loses);
  });
});

// A newer release may store a role this one does not know, and a rollback then reads it.
// `constructor` is a name every plain object has through its prototype.
describe('a role this runtime does not know', () => {
  const unknownRoles = ['analyst', 'constructor'] as unknown as ReadonlyArray<ProjectRole>;
  const capabilities: ReadonlyArray<ProjectCapability> = [
    'read',
    'deploy',
    'configure',
    'settings',
    'members',
    'delete',
  ];

  it.each(unknownRoles)('%s has no capability', (role) => {
    for (const capability of capabilities) {
      expect(hasProjectCapability(role, capability)).toBe(false);
    }
  });

  it.each(unknownRoles)('%s can change role or be removed', (role) => {
    expect(roleLosesDeployCapability(role, null)).toBe(false);
    expect(roleLosesDeployCapability(role, 'collaborator')).toBe(false);
    expect(roleLosesDeployCapability('collaborator', role)).toBe(true);
  });

  it.each(unknownRoles)('%s sees security counts only', (role) => {
    expect(securityDetailLevel({ role, credential: false })).toBe('counts');
  });

  it.each(unknownRoles)('%s gets a 403 from requireProjectCapability', async (role) => {
    const row = {
      project: { id: 'proj_000000000001', user_id: 'owner' },
      owner: { id: 'owner', suspended_reason: null },
      memberRole: role,
    };
    const query = {
      from: () => query,
      innerJoin: () => query,
      leftJoin: () => query,
      where: () => query,
      limit: async () => [row],
    };
    const db = { select: () => query } as unknown as Db;
    const denied = requireProjectCapability(db, 'proj_000000000001', 'member', 'read');
    await expect(denied).rejects.toBeInstanceOf(ProjectAccessDeniedError);
    await expect(denied).rejects.toMatchObject({ status: 403 });
  });
});
