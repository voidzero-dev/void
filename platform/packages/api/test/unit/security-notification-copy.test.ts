import { describe, expect, it } from 'vite-plus/test';
import {
  composeSecurityFindingsEmail,
  composeSecurityPublicHeldEmail,
} from '../../src/security/notification-copy.ts';
import type { SecurityFindingsEmailData } from '../../src/security/notification-copy.ts';

const DATA: SecurityFindingsEmailData = {
  platform: 'Acme',
  slug: 'acme-web',
  scanCount: 1,
  deployment: null,
  tier: 'full',
  baseDeploymentId: null,
  filesScanned: 25,
  coverage: 'partial',
  inParts: false,
  model: null,
  provider: null,
  findings: [
    {
      label: 'F-1',
      severity: 'medium',
      title: 'Open redirect',
      file: 'src/a.ts',
      urgent: false,
      duplicateNote: null,
    },
  ],
  moreFindings: 0,
  leads: 0,
};

const scanned = (data: SecurityFindingsEmailData) =>
  composeSecurityFindingsEmail(data, { kind: 'owner_admin' }).details.find((line) =>
    line.trimStart().startsWith('Scanned'),
  );

it('says a full scan in parts covered part of the project, not the whole of it', () => {
  expect(scanned(DATA)).toBe('  Scanned     whole project · full scan · 25 files · partial');
  expect(scanned({ ...DATA, inParts: true })).toBe(
    '  Scanned     part of the project · full scan · 25 files · partial',
  );
  const diff = { ...DATA, tier: 'built_diff' as const, baseDeploymentId: 'dpl_7c20' };
  expect(scanned({ ...diff, inParts: true })).toContain('changes since dpl_7c20 · built diff');
});

describe('the held-request email under public approval', () => {
  const held = (
    publicApproval: 'project' | 'admin',
    state: 'held_no_result' | 'held_findings' | 'needs_deploy',
  ) => {
    const content = composeSecurityPublicHeldEmail(
      {
        platform: 'Acme',
        slug: 'acme-web',
        requestedBy: 'a project admin',
        requestedAt: Date.UTC(2026, 11, 1),
        scanned: null,
        blockers: [],
        blockerCount: state === 'held_findings' ? 1 : 0,
        state,
        noResultReason: state === 'held_no_result' ? 'failed installation' : null,
        publicApproval,
      },
      { kind: 'requester' },
    );
    return [...content.notes, ...content.actions].join('\n');
  };

  it('offers the bypass command only when project members can bypass', () => {
    for (const state of ['held_no_result', 'needs_deploy'] as const) {
      expect(held('project', state)).toContain('Bypass:  void project zero-trust bypass');
      expect(held('project', state)).toContain('or bypass the scan.');
      expect(held('admin', state)).not.toContain('void project zero-trust bypass');
      expect(held('admin', state)).toContain('or ask a platform administrator to bypass the scan.');
    }
  });

  it('says only a platform administrator dismisses an urgent finding under admin approval', () => {
    expect(held('admin', 'held_findings')).toContain(
      'Only a platform administrator can resolve an urgent finding as false-positive or accepted-risk.',
    );
    expect(held('project', 'held_findings')).not.toContain('platform administrator');
  });
});
