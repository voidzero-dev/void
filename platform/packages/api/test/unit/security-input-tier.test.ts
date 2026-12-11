import { expect, it } from 'vite-plus/test';
import { chooseSecurityTier, securityCoverageLabel } from '../../src/security/input/tier.ts';

it('picks full with no base, the built diff against a base, and the source diff only when checked', () => {
  const based = { baseDeploymentId: 'dpl_1', baseSnapshot: true };
  const cases: Array<[Parameters<typeof chooseSecurityTier>[0], unknown]> = [
    [
      { trigger: 'deploy', baseDeploymentId: null, baseSnapshot: false },
      { tier: 'full', fullReason: 'first_scan' },
    ],
    [
      { trigger: 'deploy', baseDeploymentId: 'dpl_1', baseSnapshot: false },
      { tier: 'full', fullReason: 'no_usable_base' },
    ],
    [
      { trigger: 'deploy', ...based },
      { tier: 'built_diff', fullReason: null },
    ],
    [
      { trigger: 'gate', ...based },
      { tier: 'built_diff', fullReason: null },
    ],
    [
      { trigger: 'deploy', ...based, sourceDiff: true },
      { tier: 'source_diff', fullReason: null },
    ],
    [
      { trigger: 'rescan', ...based },
      { tier: 'full', fullReason: 'rescan' },
    ],
    [
      { trigger: 'sweep', ...based },
      { tier: 'full', fullReason: 'sweep' },
    ],
    [
      { trigger: 'fallback', ...based, fallbackOf: 'rescan' },
      { tier: 'full', fullReason: 'rescan' },
    ],
  ];
  for (const [input, expected] of cases) {
    expect(chooseSecurityTier(input), JSON.stringify(input)).toMatchObject(expected as object);
  }
});

it('says why a scan is partial', () => {
  const label = (coverageNotes: Array<string>, backlogFiles = 0) =>
    securityCoverageLabel({
      tier: 'full',
      coverage: 'partial',
      coverageNotes: ['rescan', ...coverageNotes],
      filesScanned: 32,
      backlogFiles,
    });
  expect(label(['third-party-dropped 40 files', 'partial-third-party-only'])).toBe(
    'full scan (rescan) · partial (dependencies not reviewed)',
  );
  expect(label(['dropped-oversize 2 files', 'third-party-dropped 40 files'])).toBe(
    'full scan (rescan) · partial (2 files too large to read)',
  );
  expect(label(['dropped-binary 1 files', 'third-party-unverified-dropped 3 files'])).toBe(
    'full scan (rescan) · partial (1 file not text, 3 unverified package files left out)',
  );
  // More than 5% of the bytes were registry code next to a reason of its own.
  expect(label(['third-party-dropped 40 files'])).toBe(
    'full scan (rescan) · partial (dependencies not reviewed)',
  );
  // The backlog says it all; a row from before the notes keeps the bare word.
  expect(label(['dropped-oversize 2 files'], 4600)).toBe(
    'full scan (rescan) · partial (backlog 4,600 files)',
  );
  expect(label([])).toBe('full scan (rescan) · partial');
  expect(
    securityCoverageLabel({
      tier: 'full',
      coverage: 'complete',
      coverageNotes: ['rescan', 'third-party-dropped 40 files'],
      filesScanned: 32,
      backlogFiles: 0,
    }),
  ).toBe('full scan (rescan)');
});

it('counts the files of a scan in parts; older full scans read as before', () => {
  const row = {
    tier: 'full' as const,
    coverage: 'partial' as const,
    coverageNotes: ['first-scan', 'in-parts'],
    filesScanned: 25,
    backlogFiles: 169,
  };
  expect(securityCoverageLabel(row)).toBe(
    'full scan (first scan) · 25 files · partial (backlog 169 files)',
  );
  expect(securityCoverageLabel({ ...row, coverageNotes: ['first-scan'] })).toBe(
    'full scan (first scan) · partial (backlog 169 files)',
  );
  // A diff that took files from the backlog already shows its count.
  expect(securityCoverageLabel({ ...row, tier: 'built_diff', coverageNotes: ['in-parts'] })).toBe(
    'built-output diff · 25 files · partial (backlog 169 files)',
  );
});
