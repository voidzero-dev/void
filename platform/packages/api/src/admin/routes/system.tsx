import { Hono } from 'hono';
import type { Handler } from 'hono';
import { apiError } from '../../api-error.ts';
import type { ApiEnv } from '../../env.ts';
import { executeAuditedMutation, operatorAuditIntent } from '../../operator/audit.ts';
import { backfillPlatformQueueTokens, systemHealth } from '../../operator/system-operations.ts';
import { getPlatformDisplayName } from '../../platform-identity.ts';
import { checkForNewVersion, setDailyVersionCheck } from '../../platform-version-check.ts';
import { requestTimezone } from '../fate/page-data.ts';
import { renderDashboardFatePage, renderFateListPage } from '../fate/render.ts';
import { readPlatformStatus } from '../platform-status.ts';
import { loadPlatformUpgrade, loadPlatformVersionStatus } from '../platform-upgrade.ts';
import { renderAdminPage } from '../react/server.ts';

export const adminSystem = new Hono<ApiEnv>();

adminSystem.get('/status.json', async (context) => {
  context.header('Cache-Control', 'private, no-store');
  try {
    return context.json(await readPlatformStatus(context));
  } catch {
    return apiError(
      context,
      503,
      'platform_status_unavailable',
      'Platform status is temporarily unavailable.',
    );
  }
});

adminSystem.get('/status', async (context) => {
  const snapshot = await readPlatformStatus(context).catch(() => null);
  const version = await loadPlatformVersionStatus(context).catch(() => null);
  return renderAdminPage(context, 'platformStatus', 'Platform status', {
    platformName: getPlatformDisplayName(context.env, context.req.url),
    username: context.get('user').login,
    snapshot,
    version,
    tz: requestTimezone(context),
  });
});

adminSystem.get('/status/upgrade', async (context) => {
  const upgrade = await loadPlatformUpgrade(context);
  if (!upgrade) {
    return context.redirect('/admin/status', 302);
  }
  return renderAdminPage(context, 'platformUpgrade', `Void ${upgrade.version}`, {
    platformName: getPlatformDisplayName(context.env, context.req.url),
    username: context.get('user').login,
    upgrade,
    tz: requestTimezone(context),
  });
});

// The fragments put the focus back on the control that sent the form.
adminSystem.post('/status/check-version', async (context) => {
  if (context.env.PLATFORM_INSTALLATION_ID && context.env.PLATFORM_VERSION) {
    await checkForNewVersion(context.get('db'), context.env.PLATFORM_VERSION);
  }
  return context.redirect('/admin/status#check-version', 303);
});

adminSystem.post('/status/daily-version-check', async (context) => {
  const on = (await context.req.parseBody()).daily === 'on';
  return executeAuditedMutation(
    context,
    operatorAuditIntent('system/daily-version-check', { on }),
    async () => {
      await setDailyVersionCheck(context.get('db'), on);
      return {
        response: context.redirect('/admin/status#daily-version-check', 303),
        succeeded: true,
      };
    },
  );
});

adminSystem.get('/cli-versions', (context) => renderFateListPage(context, 'cliVersions'));

adminSystem.get('/health', async (context) =>
  context.json(await systemHealth(context.get('db'), context.env, context.req.url)),
);
adminSystem.post('/backfill-queue-tokens', async (context) =>
  executeAuditedMutation(context, operatorAuditIntent('system/backfill-queue-tokens'), async () => {
    const result = await backfillPlatformQueueTokens(
      context.get('db'),
      context.env,
      false,
      context.req.query('cursor'),
    );
    return {
      response: context.json(result),
      succeeded: result.errored === 0,
    };
  }),
);

export const dashboardHandler: Handler<ApiEnv> = (context) => renderDashboardFatePage(context);
