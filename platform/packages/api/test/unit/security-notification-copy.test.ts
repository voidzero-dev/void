import { expect, it } from 'vite-plus/test';
import { composeSecurityFindingsEmail } from '../../src/security/notification-copy.ts';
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
