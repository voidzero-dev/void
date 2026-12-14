/**
 * Admin pages and actions for Void Insights (design doc 0101 "Phase 8 as built"):
 *
 *   GET  /admin/insights                                         scheduler status, meter, capacity form
 *   GET  /admin/insights/reports                                 Tier 2 queue and running reports
 *   POST /admin/insights/reports/:rid/revisions/:revId/approve   tier, window, rowCap
 *   POST /admin/insights/reports/:rid/revisions/:revId/reject    note
 *   POST /admin/insights/reports/:rid/pause | resume
 *   POST /admin/insights/settings                                'insights:capacity'
 *   POST /admin/insights/caps                                    one plan of 'plans:insights-caps'
 *
 * Approve and reject carry the revision ID the administrator reviewed; when
 * it is no longer the report's pending revision the action answers 409.
 * Every action is audited and goes back to the page it came from (pause and
 * resume post `back=project` from a project page). The pages read their data
 * through the private Fate endpoint (`admin/insights-data.ts`).
 */
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { admitReport } from '../../analytics/custom-reports/admission.ts';
import {
  INSIGHTS_CAPS_SETTING,
  MAX_ROW_CAP,
  isInsightTier,
  parseWindowText,
  readStoredTier2Caps,
  tier2CapsFor,
  writeTier2Caps,
} from '../../analytics/custom-reports/caps.ts';
import { pokeTier2 } from '../../analytics/custom-reports/scheduler-client.ts';
import {
  CustomReportError,
  approveRevision,
  pauseReport,
  rejectRevision,
  resumeReport,
} from '../../analytics/custom-reports/store.ts';
import type { CustomReportRow } from '../../analytics/custom-reports/store.ts';
import {
  INSIGHTS_CAPACITY_SETTING,
  INSIGHT_TIERS,
  isSelfHostedPlatform,
  parseInsightsCapacity,
} from '../../analytics/insights/capacity.ts';
import type { InsightTier } from '../../analytics/insights/capacity.ts';
import { pokeInsightsScheduler } from '../../analytics/insights/scheduler.ts';
import type { Db } from '../../db.ts';
import type { ApiEnv } from '../../env.ts';
import { executeAuditedMutation, operatorAuditIntent } from '../../operator/audit.ts';
import { OperatorError } from '../../operator/common.ts';
import { setPlatformSetting } from '../../platform-settings.ts';
import { customReports, projects } from '../../schema.ts';
import { renderFateListPage } from '../fate/render.ts';
import { renderOperationError } from '../operation-error.tsx';

export const INSIGHTS_HOME = '/admin/insights';
export const INSIGHTS_REPORTS = '/admin/insights/reports';

type Form = Record<string, string | File | Array<string | File>>;
type AdminContext = Context<ApiEnv>;

/** Longest rejection note kept on the revision. */
const NOTE_MAX = 2000;

function text(form: Form, name: string): string {
  const value = form[name];
  return typeof value === 'string' ? value : '';
}

function wholeNumber(form: Form, name: string, min: number, max: number): number {
  const raw = text(form, name).trim();
  const value = Number(raw);
  if (raw === '' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new OperatorError(
      400,
      `${name} must be a whole number from ${min} to ${max}.`,
      'invalid_argument',
    );
  }
  return value;
}

/** Rethrows a custom report refusal as the operator error the admin pages render. */
function rethrow(error: unknown): never {
  if (error instanceof CustomReportError) {
    throw new OperatorError(error.status, error.message, error.code);
  }
  throw error;
}

function audited(
  context: AdminContext,
  action: string,
  body: Record<string, unknown>,
  redirect: string | (() => string),
  run: () => Promise<void>,
) {
  return executeAuditedMutation(context, operatorAuditIntent(action, body), async () => {
    try {
      await run();
    } catch (error) {
      rethrow(error);
    }
    const location = typeof redirect === 'string' ? redirect : redirect();
    return { response: context.redirect(location), succeeded: true };
  });
}

/** A report by ID with its owner, for platform-wide admin actions. */
async function reportWithOwner(
  db: Db,
  reportId: string,
): Promise<{ report: CustomReportRow; ownerId: string }> {
  const [row] = await db
    .select({ report: customReports, ownerId: projects.user_id })
    .from(customReports)
    .innerJoin(projects, eq(projects.id, customReports.project_id))
    .where(eq(customReports.id, reportId))
    .limit(1);
  if (!row) {
    throw new OperatorError(404, 'This custom report no longer exists.', 'not_found');
  }
  return row;
}

function readTier(form: Form, name: string): InsightTier {
  const value = text(form, name);
  if (!isInsightTier(value)) {
    throw new OperatorError(
      400,
      `${name} must be one of ${INSIGHT_TIERS.join(', ')}.`,
      'invalid_argument',
    );
  }
  return value;
}

const app = new Hono<ApiEnv>();
app.onError(renderOperationError);
app.use('*', async (context, next) => {
  await next();
  context.res.headers.set('Cache-Control', 'no-store');
});

for (const path of ['/', '/reports']) {
  app.get(path, (context) => renderFateListPage(context, 'insights'));
}

/** Pause and resume go back to the project page they were posted from, else to the queue. */
function pauseReturn(form: Form, report: CustomReportRow): string {
  return text(form, 'back') === 'project'
    ? `/admin/projects/${encodeURIComponent(report.project_id)}#insights`
    : INSIGHTS_REPORTS;
}

app.post('/reports/:rid/revisions/:revId/approve', async (context) => {
  const reportId = context.req.param('rid');
  const revisionId = context.req.param('revId');
  const form = (await context.req.parseBody()) as Form;
  const tier = readTier(form, 'tier');
  const windowSeconds = parseWindowText(text(form, 'window').trim());
  if (windowSeconds === null) {
    throw new OperatorError(400, 'window must look like 24h, 7d or 30d.', 'invalid_argument');
  }
  const rowCap = wholeNumber(form, 'rowCap', 1, MAX_ROW_CAP);
  const db = context.get('db');
  return audited(
    context,
    `insights/reports/${reportId}/revisions/${revisionId}/approve`,
    { tier, windowSeconds, rowCap },
    INSIGHTS_REPORTS,
    async () => {
      const { ownerId } = await reportWithOwner(db, reportId);
      await approveRevision(db, {
        reportId,
        revisionId,
        adminId: context.get('user').id,
        settings: { tier, windowSeconds, rowCap },
        now: Date.now(),
        admission: async (tx, report) =>
          admitReport(context.env, tx, { reportId: report.id, ownerId, tier }),
      });
      await pokeTier2(context.env);
    },
  );
});

app.post('/reports/:rid/revisions/:revId/reject', async (context) => {
  const reportId = context.req.param('rid');
  const revisionId = context.req.param('revId');
  const form = (await context.req.parseBody()) as Form;
  const note = text(form, 'note').trim();
  if (note.length === 0 || note.length > NOTE_MAX) {
    throw new OperatorError(
      400,
      `Write a note of 1 to ${NOTE_MAX} characters for the owner.`,
      'invalid_argument',
    );
  }
  const db = context.get('db');
  return audited(
    context,
    `insights/reports/${reportId}/revisions/${revisionId}/reject`,
    {},
    INSIGHTS_REPORTS,
    async () => {
      await rejectRevision(db, {
        reportId,
        revisionId,
        adminId: context.get('user').id,
        note,
        now: Date.now(),
      });
    },
  );
});

app.post('/reports/:rid/pause', async (context) => {
  const reportId = context.req.param('rid');
  const form = (await context.req.parseBody()) as Form;
  const db = context.get('db');
  let back = INSIGHTS_REPORTS;
  return audited(
    context,
    `insights/reports/${reportId}/pause`,
    {},
    () => back,
    async () => {
      const { report } = await reportWithOwner(db, reportId);
      back = pauseReturn(form, report);
      await pauseReport(db, report, 'admin');
    },
  );
});

app.post('/reports/:rid/resume', async (context) => {
  const reportId = context.req.param('rid');
  const form = (await context.req.parseBody()) as Form;
  const db = context.get('db');
  let back = INSIGHTS_REPORTS;
  return audited(
    context,
    `insights/reports/${reportId}/resume`,
    {},
    () => back,
    async () => {
      const { report, ownerId } = await reportWithOwner(db, reportId);
      back = pauseReturn(form, report);
      await resumeReport(db, {
        report,
        asAdmin: true,
        now: Date.now(),
        admission: async () =>
          admitReport(context.env, db, {
            reportId: report.id,
            ownerId,
            tier: report.tier as InsightTier,
          }),
      });
      await pokeTier2(context.env);
    },
  );
});

/** Number fields of 'insights:capacity' the settings form posts, with their ranges. */
const CAPACITY_NUMBERS = [
  ['scheduledWindow', 50, 300],
  ['insightsSoftCap', 1, 300],
  ['boostCap', 0, 300],
  ['tier2Per5Min', 0, 300],
  ['tier2PerDay', 0, 100_000],
  ['catchupPer5Min', 0, 300],
  ['bundleSlots', 10, 11],
  ['coreDailyRetentionDays', 91, 181],
] as const;
const CAPACITY_SWITCHES = ['deployBoost', 'autoApprove', 'paused'] as const;

app.post('/settings', async (context) => {
  const form = (await context.req.parseBody()) as Form;
  const body: Record<string, unknown> = {};
  for (const [name, min, max] of CAPACITY_NUMBERS) {
    body[name] = wholeNumber(form, name, min, max);
  }
  for (const name of CAPACITY_SWITCHES) {
    body[name] = text(form, name) === 'yes';
  }
  body.coreTier = readTier(form, 'coreTier');
  const d1d4 = readTier(form, 'd1d4Tier');
  const d5 = readTier(form, 'd5Tier');
  const shardSize = text(form, 'shardSize').trim();
  body.shardSize = shardSize === '' ? null : wholeNumber(form, 'shardSize', 10, 100_000);
  const selfHosted = isSelfHostedPlatform(context.env);
  const capacity = parseInsightsCapacity({ ...body, dimsTier: { d1d4, d5 } }, selfHosted);
  // The reader drops anything out of range; refuse instead of saving a silent default.
  for (const [name] of CAPACITY_NUMBERS) {
    if (capacity[name] !== body[name]) {
      throw new OperatorError(400, `${name} is out of range for this window.`, 'invalid_argument');
    }
  }
  if (
    capacity.coreTier !== body.coreTier ||
    capacity.dimsTier.d1d4 !== d1d4 ||
    capacity.dimsTier.d5 !== d5
  ) {
    throw new OperatorError(
      400,
      'CORE runs every 5m, 15m, 30m or 1h; lists every 15m, 30m or 1h.',
      'invalid_argument',
    );
  }
  return audited(context, 'insights/settings', { ...body, d1d4, d5 }, INSIGHTS_HOME, async () => {
    await setPlatformSetting(context.get('db'), INSIGHTS_CAPACITY_SETTING, capacity);
    await pokeInsightsScheduler(context.env, capacity).catch((error: unknown) =>
      console.warn('[insights] scheduler poke after a settings change failed', error),
    );
  });
});

app.post('/caps', async (context) => {
  const form = (await context.req.parseBody()) as Form;
  const planId = text(form, 'planId').trim();
  if (planId.length === 0 || planId.length > 64) {
    throw new OperatorError(400, 'Choose a plan.', 'invalid_argument');
  }
  const tiers = INSIGHT_TIERS.filter((tier) => text(form, `tier:${tier}`) === 'yes');
  if (tiers.length === 0) {
    throw new OperatorError(400, 'Allow at least one tier.', 'invalid_argument');
  }
  const db = context.get('db');
  const fallback = tier2CapsFor(
    await readStoredTier2Caps(db),
    planId,
    isSelfHostedPlatform(context.env),
  );
  const caps = {
    reports: wholeNumber(form, 'reports', 0, 10_000),
    tiers,
    runsPerDay: wholeNumber(form, 'runsPerDay', 0, 1_000_000),
    previewsPerHour: wholeNumber(form, 'previewsPerHour', 0, 10_000),
    submitsPerHour: wholeNumber(form, 'submitsPerHour', 0, 10_000),
    // The Plans form posts boostField with its checkbox, which sends nothing when unticked.
    boost:
      text(form, 'boostField') === 'yes' || form.boost !== undefined
        ? text(form, 'boost') === 'yes'
        : fallback.boost,
  };
  return audited(
    context,
    'insights/caps',
    { planId, ...caps, tiers: [...tiers] },
    `/admin/config/plans#${encodeURIComponent(INSIGHTS_CAPS_SETTING)}`,
    async () => {
      await writeTier2Caps(db, planId, caps);
    },
  );
});

export default app;
