import { VISIT_RANGES, isVisitRangeId } from '@void/edge/visit-analytics';
import type { VisitRangeId } from '@void/edge/visit-analytics';
import { platformProjectHostnames, readPlatformApplication } from '@void/platform';
import { eq, sql as drizzleSql } from 'drizzle-orm';
import { Hono } from 'hono';
import {
  EMPTY_VISIT_ROWS,
  buildVisitBody,
  buildVisitQueries,
  isVisitTraffic,
  visitWindow,
} from '../analytics/visit-queries.ts';
import type {
  ProjectAnalyticsBody,
  ProjectAnalyticsSettingsBody,
  VisitQueryName,
  VisitRows,
  VisitTraffic,
} from '../analytics/visit-queries.ts';
import { uploadPool } from '../concurrency.ts';
import type { Db } from '../db.ts';
import { getDomainsByProjectId } from '../db/domains.ts';
import { isDevBypass } from '../env.ts';
import type { ApiEnv } from '../env.ts';
import { projectAnalyticsOffKey } from '../routing-records.ts';
import { projects } from '../schema.ts';
import type { Project } from '../types.ts';
import { requireProjectRouteCapability } from './project-access.ts';
import { getRequestsDataset, queryAnalyticsEngine } from './usage.ts';

const DEFAULT_RANGE: VisitRangeId = '7d';
const DEFAULT_TRAFFIC: VisitTraffic = 'human';
const MAX_PATH_BYTES = 1024;
const QUERY_CONCURRENCY = 3;
const KV_RETRY_DELAYS_MS = [100, 400];

type BadParam = Readonly<{ error: string; message: string }>;

function badParam(name: string, message: string): BadParam {
  return { error: `invalid ${name} parameter`, message };
}

function isControlCharacter(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

/** A path filter: starts with `/`, at most 1024 bytes of UTF-8, no control characters. */
function validPath(path: string): boolean {
  if (!path.startsWith('/') || new TextEncoder().encode(path).length > MAX_PATH_BYTES) {
    return false;
  }
  for (let index = 0; index < path.length; index++) {
    if (isControlCharacter(path.charCodeAt(index))) {
      return false;
    }
  }
  return true;
}

/** The hosts dispatch can record for this project: platform host, workers.dev alias, custom domains. */
async function projectHosts(
  db: Db,
  env: ApiEnv['Bindings'],
  project: Project,
): Promise<Array<string>> {
  const domains = await getDomainsByProjectId(db, project.id);
  return [
    ...new Set(
      [
        ...platformProjectHostnames(project, readPlatformApplication(env)),
        ...domains.map((domain) => domain.hostname),
      ].map((host) => host.toLowerCase()),
    ),
  ];
}

class AnalyticsUnavailableError extends Error {}

async function runVisitQuery(
  env: ApiEnv['Bindings'],
  sql: string,
): Promise<ReadonlyArray<Record<string, unknown>>> {
  let response: Response;
  try {
    response = await queryAnalyticsEngine(env.CF_ACCOUNT_ID, env.CF_API_TOKEN, sql);
  } catch (error) {
    throw new AnalyticsUnavailableError('Analytics Engine request failed', { cause: error });
  }
  if (!response.ok) {
    // Discard the body unread: it can carry the query and account details.
    await response.body?.cancel();
    throw new AnalyticsUnavailableError(`Analytics Engine returned HTTP ${response.status}`);
  }
  let json: unknown;
  try {
    json = await response.json();
  } catch (error) {
    throw new AnalyticsUnavailableError('Analytics Engine returned non-JSON', { cause: error });
  }
  const data: unknown = json && typeof json === 'object' ? (json as { data?: unknown }).data : null;
  if (!Array.isArray(data)) {
    throw new AnalyticsUnavailableError('Analytics Engine returned no data array');
  }
  return data.filter(
    (row): row is Record<string, unknown> => row !== null && typeof row === 'object',
  );
}

class AnalyticsSettingUnavailableError extends Error {}

/** Puts (off) or deletes (on) the marker, with retries. Throws AnalyticsSettingUnavailableError. */
async function writeAnalyticsMarker(
  routing: KVNamespace,
  projectId: string,
  enabled: boolean,
): Promise<void> {
  const key = projectAnalyticsOffKey(projectId);
  for (let attempt = 0; ; attempt++) {
    try {
      await (enabled ? routing.delete(key) : routing.put(key, '1'));
      return;
    } catch (error) {
      const delay = KV_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) {
        throw new AnalyticsSettingUnavailableError('analytics marker write failed', {
          cause: error,
        });
      }
      await new Promise((resolve) => {
        setTimeout(resolve, delay);
      });
    }
  }
}

/**
 * Removes the off marker after `analytics_enabled = true` has committed. It runs
 * under the project row lock and checks the committed value again, so a
 * concurrent "off" that committed in between keeps its marker.
 */
async function publishCommittedAnalyticsOn(
  db: Db,
  routing: KVNamespace,
  projectId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ enabled: projects.analytics_enabled })
      .from(projects)
      .where(eq(projects.id, projectId))
      .for('update')
      .limit(1);
    if (row?.enabled) {
      await writeAnalyticsMarker(routing, projectId, true);
    }
  });
}

/**
 * The setting dispatch acts on. Dispatch reads only the ROUTING off marker. A
 * change that failed part way ("on" committed but the marker delete failed, or
 * "off" wrote the marker but its commit failed) leaves the column on with the
 * marker there; that is reported as off with `settingPending`. A saved "off"
 * needs no KV read: its marker is written before the column commits. When the
 * marker cannot be read, the saved setting is reported, so a KV hiccup does not
 * fail the whole read.
 */
async function effectiveAnalyticsSetting(
  routing: KVNamespace,
  projectId: string,
  saved: boolean,
): Promise<{ enabled: boolean; settingPending: boolean }> {
  if (!saved) {
    return { enabled: false, settingPending: false };
  }
  let marker: string | null;
  try {
    marker = await routing.get(projectAnalyticsOffKey(projectId));
  } catch (error) {
    console.warn(`[analytics] off marker read failed for project ${projectId}`, error);
    return { enabled: true, settingPending: false };
  }
  return marker === null
    ? { enabled: true, settingPending: false }
    : { enabled: false, settingPending: true };
}

const projectAnalytics = new Hono<ApiEnv>()
  .get('/:id/analytics', async (context) => {
    const projectId = context.req.param('id');
    const access = await requireProjectRouteCapability(context, projectId, 'read');
    if (access instanceof Response) {
      return access;
    }

    const rangeParam = context.req.query('range') || DEFAULT_RANGE;
    if (!isVisitRangeId(rangeParam)) {
      return context.json(badParam('range', 'Use one of 24h, 7d, 30d or 90d.'), 400);
    }
    const trafficParam = context.req.query('traffic') || DEFAULT_TRAFFIC;
    if (!isVisitTraffic(trafficParam)) {
      return context.json(badParam('traffic', 'Use one of human, bots or all.'), 400);
    }
    const pathsHidden = context.env.PLATFORM_RUNTIME_LOGS === 'minimal';
    const path = context.req.query('path') || null;
    if (path !== null) {
      if (pathsHidden) {
        return context.json(
          badParam('path', 'This platform does not record page paths, so it cannot filter by one.'),
          400,
        );
      }
      if (!validPath(path)) {
        return context.json(
          badParam(
            'path',
            'Use a path that starts with "/", has no control characters and is at most 1024 bytes.',
          ),
          400,
        );
      }
    }

    const db = context.get('db');
    const [hosts, setting] = await Promise.all([
      projectHosts(db, context.env, access.project),
      effectiveAnalyticsSetting(context.env.ROUTING, projectId, access.project.analytics_enabled),
    ]);
    const hostParam = context.req.query('host')?.toLowerCase() || null;
    if (hostParam !== null && !hosts.includes(hostParam)) {
      return context.json(
        badParam('host', `Use one of this project's hosts: ${hosts.join(', ')}.`),
        400,
      );
    }

    const window = visitWindow(VISIT_RANGES[rangeParam], new Date());
    const bodyInput = {
      projectId,
      range: rangeParam,
      window,
      ...setting,
      pathsHidden,
      hosts,
      filter: { host: hostParam, path, traffic: trafficParam },
    };
    const headers = { 'Cache-Control': 'private, max-age=60' };

    // Dev bypass: skip the slow Analytics Engine API, as the usage routes do.
    if (isDevBypass(context.env)) {
      const body: ProjectAnalyticsBody = buildVisitBody({ ...bodyInput, rows: EMPTY_VISIT_ROWS });
      return context.json(body, 200, headers);
    }

    const queries = buildVisitQueries({
      dataset: getRequestsDataset(context.env),
      projectId,
      window,
      host: hostParam,
      path,
      traffic: trafficParam,
      pathsHidden,
      referrerLimit: 10 + hosts.length,
    });
    const results = new Map<VisitQueryName, ReadonlyArray<Record<string, unknown>>>();
    try {
      await uploadPool(queries, QUERY_CONCURRENCY, async (query) => {
        results.set(query.name, await runVisitQuery(context.env, query.sql));
      });
    } catch (error) {
      if (!(error instanceof AnalyticsUnavailableError)) {
        throw error;
      }
      console.error(`[analytics] visit query failed for project ${projectId}: ${error.message}`);
      return context.json({ error: 'analytics unavailable' }, 503);
    }

    const rows: VisitRows = {
      series: results.get('series') ?? [],
      pages: pathsHidden ? null : (results.get('pages') ?? []),
      referrers: pathsHidden ? null : (results.get('referrers') ?? []),
      countries: results.get('countries') ?? [],
      devices: results.get('devices') ?? [],
      browsers: results.get('browsers') ?? [],
    };
    const body: ProjectAnalyticsBody = buildVisitBody({ ...bodyInput, rows });
    return context.json(body, 200, headers);
  })

  .put('/:id/analytics/settings', async (context) => {
    const projectId = context.req.param('id');
    const access = await requireProjectRouteCapability(context, projectId, 'settings');
    if (access instanceof Response) {
      return access;
    }
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return context.json(
        {
          error: 'a JSON body is required',
          message: 'Send a JSON body such as {"enabled":false}.',
        },
        400,
      );
    }
    const enabled =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>).enabled
        : undefined;
    if (typeof enabled !== 'boolean') {
      return context.json(
        { error: 'enabled must be a boolean', message: 'Set "enabled" to true or false.' },
        400,
      );
    }

    // Dispatch reads only the ROUTING marker, and KV is not part of the
    // transaction. Each step is ordered so that a failure at any point (KV
    // error, unknown KV outcome, failed commit) leaves collection off, never
    // on while the column says off:
    //   off: put marker -> commit false
    //   on:  commit true -> delete marker (under the row lock, if still true)
    // A failure answers an error; sending the setting again repairs it.
    const db = context.get('db');
    let locked: Response | null;
    try {
      locked = await db.transaction(async (tx) => {
        await tx.execute(drizzleSql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
        const lockedAccess = await requireProjectRouteCapability(
          context,
          projectId,
          'settings',
          tx,
        );
        if (lockedAccess instanceof Response) {
          return lockedAccess;
        }
        if (!enabled) {
          await writeAnalyticsMarker(context.env.ROUTING, projectId, false);
        }
        await tx
          .update(projects)
          .set({ analytics_enabled: enabled })
          .where(eq(projects.id, projectId));
        return null;
      });
      if (!locked && enabled) {
        await publishCommittedAnalyticsOn(db, context.env.ROUTING, projectId);
      }
    } catch (error) {
      if (!(error instanceof AnalyticsSettingUnavailableError)) {
        throw error;
      }
      console.error(`[analytics] setting not saved for project ${projectId}`, error.cause);
      return context.json(
        {
          error: 'analytics setting unavailable',
          message: 'The analytics setting could not be saved. Try again.',
        },
        503,
      );
    }
    if (locked) {
      return locked;
    }
    const result: ProjectAnalyticsSettingsBody = { projectId, enabled };
    return context.json(result);
  });

export default projectAnalytics;
