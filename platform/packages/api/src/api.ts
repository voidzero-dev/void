// Type-only API route definition for use by the dashboard's hc client.
// This file must NOT import admin routes (.tsx) — the dashboard's tsconfig
// doesn't support Hono JSX.

import { Hono } from 'hono';
import type { ApiEnv } from './env.ts';
import domains from './routes/domains.ts';
import me from './routes/me.ts';
import projectAnalyticsRoutes from './routes/project-analytics.ts';
import projectReportsRoutes from './routes/project-reports.ts';
import projectSecurityRoutes from './routes/project-security.ts';
import projectZeroTrustRoutes from './routes/project-zero-trust.ts';
import projects from './routes/projects.ts';
import secrets from './routes/secrets.ts';
import { projectUsage, accountUsage } from './routes/usage.ts';
import type { listSecurityFindings } from './security/project-findings.ts';
import type { SecurityModelChoices } from './security/project-settings.ts';
import type { listSecurityScans, projectSecurityStatus } from './security/project-view.ts';
import type { PublicRequestView } from './security/public-gate.ts';

const api = new Hono<ApiEnv>()
  .route('/me', me)
  .route('/projects', projects)
  .route('/projects', secrets)
  .route('/projects', domains)
  .route('/projects', projectZeroTrustRoutes)
  .route('/projects', projectSecurityRoutes)
  .route('/projects', projectUsage)
  .route('/projects', projectAnalyticsRoutes)
  .route('/projects', projectReportsRoutes)
  .route('/usage', accountUsage);

export type ApiRoutes = typeof api;

// The project security routes check access before they answer, which hc cannot type,
// so their bodies are named here for the dashboard (M29).

/** `GET /projects/:id/security`. */
export type ProjectSecurityBody = Omit<
  Awaited<ReturnType<typeof projectSecurityStatus>>,
  'publicRequest'
> & {
  publicRequest: PublicRequestView | null;
  modelChoices: SecurityModelChoices;
};

/** `GET /projects/:id/security/findings`. */
export type ProjectSecurityFindingsBody = Awaited<ReturnType<typeof listSecurityFindings>>;

/** `GET /projects/:id/security/scans`. */
export type ProjectSecurityScansBody = Awaited<ReturnType<typeof listSecurityScans>>;

/** `GET /projects/:id/analytics`, its `/breakdown` and `PUT /projects/:id/analytics/settings`. */
export type {
  ProjectAnalyticsBody,
  ProjectAnalyticsBreakdownBody,
  ProjectAnalyticsSettingsBody,
} from './analytics/visit-queries.ts';

/** `PUT /projects/:id/analytics/people`. */
export type { ProjectPeopleSettingsBody } from './analytics/people/settings.ts';

/** `GET /projects/:id/analytics?report=<name>`: the nine Insights reports. */
export type {
  AudienceReportBody,
  BotsReportBody,
  DeploysReportBody,
  ErrorsReportBody,
  InsightReportName,
  InsightsDeployMarker,
  InsightsListMeta,
  InsightsMeta,
  InsightsReportBody,
  PagesReportBody,
  PeopleActive,
  PeopleReportBody,
  PerformanceReportBody,
  SourcesReportBody,
  TrafficReportBody,
} from './analytics/insights/report-types.ts';
export type { InsightTier } from './analytics/insights/capacity.ts';

/** Tier 2 custom reports (`/projects/:id/reports`). */
export type {
  CustomReportCheckBody,
  CustomReportDetailBody,
  CustomReportListBody,
  CustomReportRevisionBody,
  CustomReportRunBody,
  CustomReportRunSummary,
  CustomReportSqlError,
  CustomReportSummary,
  CustomReportUsage,
} from './analytics/custom-reports/views.ts';
