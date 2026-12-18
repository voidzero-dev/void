import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { parseProjectArgs } from '../../src/cli/project-args.ts';
import { runProjectCommand } from '../../src/cli/project-cmd.ts';
import { checkResultLines } from '../../src/cli/project-security-check.ts';
import {
  formatFinding,
  formatFindingList,
  formatScans,
  formatStatus,
  rescanConfirmLines,
  scanStatusCopy,
} from '../../src/cli/project-security.ts';
import type { SecurityFinding } from '../../src/cli/security-api-types.ts';
import { captureOutput, linkedProject } from '../helpers/cli-command.ts';
import { withPlatformDiscovery } from '../helpers/platform-discovery.ts';
import { scanSummary, securityStatus } from '../helpers/security-status.ts';

const linked = async () => await linkedProject({ slug: 'acme-web' });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const status = securityStatus({
  urgent: {
    count: 1,
    counts: { critical: 1, high: 0 },
    oldestFirstSeenAt: '2026-11-10T00:00:00.000Z',
    findings: [{ id: 'F-12', severity: 'critical' }],
    more: 0,
    detail: 'full',
  },
  budget: {
    capUsd: 100,
    capSource: 'own',
    ceilingUsd: 100,
    spentUsd: 12.4,
    month: '2026-11-01',
    resetsAt: '2026-12-01T00:00:00.000Z',
  },
});

function route(handlers: Record<string, () => Response>) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  vi.stubGlobal(
    'fetch',
    withPlatformDiscovery(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: url.pathname + url.search, body });
      const handler = handlers[`${method} ${url.pathname}`];
      return handler ? handler() : new Response('404 Not Found', { status: 404 });
    }),
  );
  return calls;
}

const run = (root: string, args: Array<string>) => runProjectCommand(root, parseProjectArgs(args));
const S = '/projects/project_1/security';
const F = `${S}/findings`;
it('explains the per-scan spend limit in project status and scan history', () => {
  const lastScan = {
    ...status.lastScan!,
    status: 'incomplete' as const,
    statusReason: 'spend_cap',
  };
  expect(scanStatusCopy({ ...status, lastScan })).toContain('Last scan reached its spend limit.');
  expect(formatScans([lastScan]).join('\n')).toContain('scan spend limit reached');
  const check = { check: { ...lastScan, coverageNotes: [] }, ended: true, result: null };
  expect(checkResultLines('acme-web', check)[1]).toContain('incomplete (spend limit reached)');
});

it('says a large app is reviewed in parts and names the files not scanned yet', () => {
  const lastRow = (value: typeof status) =>
    formatStatus('acme-web', value).find((text) => text.startsWith('  Last scan'));
  expect(lastRow(securityStatus({ lastScan: null }))).toBe(
    '  Last scan  none yet. The first scan runs after your next deploy and reviews the whole app, in parts if it is large.',
  );
  const lastScan = scanSummary({ status: 'incomplete', statusReason: 'turn_limit' });
  expect(scanStatusCopy(securityStatus({ lastScan }))).toBe(
    'Last scan was partial (turn_limit). Confirmed findings it found are kept. The next scan reviews the whole app, in parts if it is large.',
  );
  const lastSuccessfulScan = scanSummary({ status: 'succeeded', deploymentId: 'dpl_7c20' });
  expect(scanStatusCopy(securityStatus({ lastScan, lastSuccessfulScan, backlogFiles: 35 }))).toBe(
    'Last scan was partial (turn_limit). Confirmed findings it found are kept. The next scan covers changes since dpl_7c20 and continues with the 35 files not scanned yet.',
  );
  expect(scanStatusCopy(securityStatus({ lastScan, lastSuccessfulScan }))).toContain(
    'The next scan covers changes since dpl_7c20.',
  );
});

it('calls the rescan cost an estimate, also from a platform that sends only worstCaseUsd', () => {
  const preview = {
    deploymentId: 'dep_1',
    alreadyScanned: false,
    model: '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
    budget: null,
  };
  for (const amounts of [{ estimatedUsd: 0.504, worstCaseUsd: 0.504 }, { worstCaseUsd: 0.504 }]) {
    const text = rescanConfirmLines({ ...preview, ...amounts }).join('\n');
    expect(text).toContain('Estimated cost: up to $0.50.');
    expect(text).not.toContain('can cost');
  }
});
const finding = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  verdict: 'confirmed',
  severity: 'high',
  state: 'open',
  urgent: true,
  revision: 2,
  title: `title ${id}`,
  file: 'src/a.ts',
  line: 3,
  ...extra,
});

describe('void project security', () => {
  it('prints the status, one JSON document with --json, and names an old platform', async () => {
    const root = await linked();
    route({ [`GET ${S}`]: () => Response.json(status) });
    const out = captureOutput();
    await run(root, ['security', 'status']);
    expect(out.output()).toContain('1 open (1 critical) · oldest Nov 10');
    expect(out.output()).toContain('$12.40 of $100.00 this month (project cap) · resets Dec 1');
    out.clear();
    await run(root, ['security', 'status', '--json']);
    expect(JSON.parse(out.output())).toMatchObject({
      policy: { mode: 'all' },
      counts: { leads: 3 },
    });
    route({});
    await expect(run(root, ['security', 'status'])).rejects.toThrow(
      'does not support security audits',
    );
  });

  it('lists findings without leads and shows one in full', async () => {
    const root = await linked();
    route({
      [`GET ${F}`]: () =>
        Response.json({
          findings: [finding('F-1'), finding('F-2', { verdict: 'needs_validation' })],
          nextCursor: null,
        }),
      [`GET ${F}/F-1`]: () =>
        Response.json({ finding: finding('F-1', { evidence: 'EVID', fix: 'FIXTEXT' }) }),
    });
    const out = captureOutput();
    await run(root, ['security', 'list']);
    expect(out.output()).toContain('F-1');
    expect(out.output()).toContain('1 lead is hidden. Show them with --leads.');
    out.clear();
    await run(root, ['security', 'show', 'F-1']);
    expect(out.output()).toContain('EVID');
    expect(out.output()).toContain('FIXTEXT');
  });

  it('resolves with the revision it read, keeps going after a refusal, then fails', async () => {
    const root = await linked();
    const calls = route({
      [`GET ${F}/F-1`]: () => Response.json({ finding: finding('F-1', { revision: 4 }) }),
      [`GET ${F}/F-2`]: () => Response.json({ finding: finding('F-2') }),
      [`GET ${F}/F-3`]: () => Response.json({ finding: finding('F-3') }),
      [`POST ${F}/F-1/resolve`]: () =>
        Response.json({ ok: true, id: 'F-1', state: 'resolved', resolution: 'fixed' }),
      [`POST ${F}/F-2/resolve`]: () =>
        Response.json(
          { error: 'finding_changed', message: 'F-2 is already resolved (fixed).' },
          { status: 409 },
        ),
      [`POST ${F}/F-3/resolve`]: () =>
        Response.json({ error: 'conflict', message: 'Try again.' }, { status: 409 }),
      [`GET ${S}`]: () => Response.json(status),
    });
    const out = captureOutput();
    await expect(
      run(root, ['security', 'resolve', 'F-1,F-2,F-3', '--reason', 'fixed', '--comment', 'Bound']),
    ).rejects.toThrow('project: Not resolved: F-2, F-3.');
    expect(out.output()).toContain('F-1 resolved (fixed)');
    // The id is not repeated when the platform message already starts with it.
    expect(out.output()).toContain('✖ F-2 is already resolved (fixed).');
    expect(out.output()).toContain('✖ F-3: Try again.');
    expect(calls.find((c) => c.path === `${F}/F-1/resolve`)?.body).toEqual({
      reason: 'fixed',
      comment: 'Bound',
      expectedRevision: 4,
    });
  });

  it('sets the budget and accepts a provider notice only with the version the platform names', async () => {
    const root = await linked();
    let puts = 0;
    const calls = route({
      [`PUT ${S}/budget`]: () => Response.json({ ok: true, budget: status.budget }),
      [`PUT ${S}/model`]: () =>
        ++puts === 1
          ? Response.json(
              { error: 'provider_notice_not_accepted', version: 3, notice: ['Run by Anthropic.'] },
              { status: 422 },
            )
          : Response.json({ ok: true, model: { ...status.model, id: 'anthropic/claude-x' } }),
    });
    const out = captureOutput();
    await run(root, ['security', 'budget', '--usd', '40']);
    expect(out.output()).toContain('scan budget set to $40.00 / month');
    expect(calls[0]?.body).toEqual({ monthlyUsd: 40 });
    await run(root, ['security', 'model', 'anthropic/claude-x', '--accept-provider-notice']);
    expect(out.output()).toContain('Run by Anthropic.');
    const versions = calls
      .slice(1)
      .map((c) => (c.body as { acceptProviderNoticeVersion?: number }).acceptProviderNoticeVersion);
    expect(versions).toEqual([0, 3]);
  });

  it('previews a scan, needs --yes without a terminal, then queues it', async () => {
    const root = await linked();
    let posts = 0;
    const calls = route({
      [`POST ${S}/scans`]: () =>
        ++posts === 1
          ? Response.json({ dryRun: true, deploymentId: 'dpl_9a1d', tier: 'full', model: '@cf/x' })
          : Response.json(
              {
                ok: true,
                scanId: 'ss_new',
                deploymentId: 'dpl_9a1d',
                tier: 'full',
                model: '@cf/x',
              },
              { status: 202 },
            ),
    });
    await expect(run(root, ['security', 'scan', '--json'])).rejects.toThrow('Add --yes');
    posts = 0;
    const out = captureOutput();
    await run(root, ['security', 'scan', '--yes']);
    expect(calls.map((c) => c.body)).toEqual([{ dryRun: true }, { dryRun: true }, {}]);
    expect(out.output()).toContain('✓ Scan ss_new of dpl_9a1d queued.');
  });

  it('shows the model choices and names them when a pick is refused', async () => {
    const root = await linked();
    const choices = {
      choices: [
        { id: '@cf/deepseek-ai/deepseek-v4.1-flash-1214', thirdParty: false },
        { id: '@cf/zai-org/glm-5.3', thirdParty: false },
      ],
    };
    route({
      [`GET ${S}`]: () => Response.json({ ...status, modelChoices: choices }),
      [`PUT ${S}/model`]: () =>
        Response.json(
          { error: 'security_model_not_allowed', message: 'x/y is not a security audit model.' },
          { status: 422 },
        ),
    });
    const out = captureOutput();
    await run(root, ['security', 'model']);
    const lines = out.output().split('\n');
    expect(lines).toContain('  Choices    @cf/deepseek-ai/deepseek-v4.1-flash-1214');
    expect(lines).toContain('             @cf/zai-org/glm-5.3');
    expect(lines).toContain(
      '  Change     void project security model <id>   or   void project security model --default',
    );
    // The model asked for is the one in use: no second line repeats it.
    expect(out.output()).not.toContain('Asked for');
    await expect(run(root, ['security', 'model', 'x/y'])).rejects.toThrow(
      'x/y is not a security audit model. Models you can pick: @cf/deepseek-ai/deepseek-v4.1-flash-1214, @cf/zai-org/glm-5.3.',
    );
  });
});

describe('void project security output', () => {
  const asFinding = (id: string, extra: Record<string, unknown> = {}): SecurityFinding => ({
    ...finding(id),
    verdict: 'confirmed',
    severity: 'high',
    ...extra,
  });

  it('fits the finding and scan columns to their values', () => {
    expect(formatFindingList([asFinding('F-1')])).toEqual([
      'F-1  high  open  title F-1 (src/a.ts:3)',
    ]);
    const list = formatFindingList([
      asFinding('F-1'),
      asFinding('F-10', {
        severity: 'informational',
        state: 'resolved',
        resolution: 'false_positive',
      }),
    ]);
    expect(list[1]).toBe('F-10  informational  resolved (false positive)  title F-10 (src/a.ts:3)');
    expect(list[0]?.indexOf('title')).toBe(list[1]?.indexOf('title'));

    const scans = formatScans([
      scanSummary({ status: 'succeeded', trigger: 'local', deploymentId: null }),
      scanSummary({ status: 'succeeded', trigger: 'rescan', deploymentId: 'dpl_7phduml24lqz' }),
    ]);
    expect(scans[0]?.indexOf('local')).toBe(scans[1]?.indexOf('rescan'));
  });

  it('words the history and leaves blank lines empty', () => {
    const event = {
      actorKind: 'user',
      actorRole: 'owner',
      actor: 'a@example.com',
      comment: null,
      createdAt: '2026-12-01T12:01:00.000Z',
    };
    const lines = formatFinding(asFinding('F-4', { evidence: 'first\n\nsecond' }), [
      {
        ...event,
        action: 'severity_edited',
        resolution: null,
        severityFrom: 'low',
        severityTo: 'high',
      },
      { ...event, action: 'resolved', resolution: 'false_positive', comment: 'one\n\ntwo' },
    ]);
    const text = lines.join('\n');
    expect(text).toContain('· severity edited (low → high) ·');
    expect(text).toContain('· resolved (false positive) ·');
    expect(text).not.toContain('severity_edited');
    expect(lines.filter((line) => line.trim() === '' && line !== '')).toEqual([]);
  });

  it('names the mode only when it, not the project rule, decides', () => {
    const policy = {
      mode: 'public',
      applies: true,
      reason: 'a platform admin turned scans on for this project',
      publicGate: false,
    };
    const line = (override?: 'always' | 'inherit') =>
      formatStatus('acme-web', securityStatus({ policy: { ...policy, override } })).find((text) =>
        text.startsWith('  Policy'),
      );
    expect(line('always')).toBe(
      '  Policy     applies: a platform admin turned scans on for this project',
    );
    expect(line('inherit')).toContain('(Public projects only)');
    // An older platform sends no rule: the mode stays named.
    expect(line()).toContain('(Public projects only)');
  });

  it('explains a project the platform does not scan under Selected projects only', () => {
    const policy = {
      mode: 'selected',
      applies: false,
      reason: 'the platform scans selected projects only',
      publicGate: false,
      override: 'inherit' as const,
    };
    const lastScan = scanSummary({ status: 'skipped', statusReason: 'not_selected' });
    const lines = formatStatus('acme-web', securityStatus({ policy, lastScan }));
    expect(lines.find((text) => text.startsWith('  Policy'))).toBe(
      '  Policy     does not apply: the platform scans selected projects only',
    );
    expect(scanStatusCopy(securityStatus({ policy, lastScan }))).toBe(
      'Not scanned: the platform scans selected projects only.',
    );
  });

  it('explains that a static or SPA site is not scanned', () => {
    const policy = {
      mode: 'all',
      applies: false,
      reason: 'a static or SPA site has no source code to scan',
      publicGate: false,
      override: 'inherit' as const,
    };
    const lastScan = scanSummary({ status: 'skipped', statusReason: 'no_source' });
    const lines = formatStatus('acme-docs', securityStatus({ policy, lastScan }));
    expect(lines.find((text) => text.startsWith('  Policy'))).toBe(
      '  Policy     does not apply: a static or SPA site has no source code to scan',
    );
    expect(scanStatusCopy(securityStatus({ policy, lastScan }))).toBe(
      'Not scanned: a static or SPA site has no source code to scan.',
    );
  });
});
