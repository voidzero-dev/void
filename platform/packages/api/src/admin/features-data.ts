import {
  PLATFORM_CAPABILITY_NAMES,
  PLATFORM_FEATURES,
  platformFeatureSlug,
  platformFeatureTokenChecks,
} from '@void/platform';
import type {
  PlatformCapabilityName,
  PlatformFeatureGroup,
  PlatformFeatureWhenOff,
} from '@void/platform';
import { sql } from 'drizzle-orm';
import type { Context } from 'hono';
import { getPlatformCapabilities } from '../capabilities.ts';
import { readBudgetFor } from '../cloudflare-read-budget.ts';
import { customDomainSetupLinks, readCustomDomainSetup } from '../custom-domain-setup.ts';
import type { DbOrTx } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { getAuthenticationConfiguration } from '../operator/auth-config.ts';
import {
  ACCOUNT_NOT_READY_STATUS,
  readPlatformFeatureProjects,
  readPlatformFeatureSettings,
  TOKEN_CHECK_FAILED_STATUS,
  TOKEN_PERMISSION_MISSING_STATUS,
} from '../platform-features.ts';
import { usesCustomDomainRoutes } from '../provisioning/custom-domain-routes.ts';

/** Why the last check of the platform's token didn't pass. It stays until one does. */
export type FeatureTokenProblem = 'missing' | 'unchecked';

export type FeatureRowData = Readonly<{
  capability: PlatformCapabilityName;
  /** The name in requests, such as `ai-search`. */
  name: string;
  title: string;
  group: PlatformFeatureGroup;
  summary: string;
  on: boolean;
  /** The feature that this one is a part of, while that one is off. */
  needs: Readonly<{ capability: PlatformCapabilityName; title: string }> | null;
  /** The slugs of up to three live projects that use it, newest deploy first. */
  projects: ReadonlyArray<string>;
  projectCount: number;
  tokenProblem: FeatureTokenProblem | null;
  /** What the platform's token needs for it, as Cloudflare's dashboard names it. */
  permissions: ReadonlyArray<string>;
  cost: string;
  projectLimit: string | null;
  warning: string | null;
  /** Null when only an upgrade can change the feature. */
  whenOff: PlatformFeatureWhenOff | null;
}>;

export type FeatureEventData = Readonly<{
  id: string;
  login: string;
  title: string;
  on: boolean;
  outcome: 'changed' | 'refused' | 'failed';
  at: string;
}>;

export async function loadFeatures(context: Context<ApiEnv>) {
  const { env } = context;
  const db = context.get('db');
  const [settings, projects, tokenProblems, events, authentication] = await Promise.all([
    readPlatformFeatureSettings(db, env),
    readPlatformFeatureProjects(db),
    readTokenProblems(db),
    readFeatureEvents(db),
    getAuthenticationConfiguration(context),
  ]);
  const features: Array<FeatureRowData> = settings.features.map(({ name, on, needs }) => {
    const users = projects.get(name) ?? [];
    const slug = platformFeatureSlug(name);
    return {
      ...describeFeature(name, { customDomainRoutes: usesCustomDomainRoutes(env) }),
      name: slug,
      on,
      needs: needs && { capability: needs, title: PLATFORM_FEATURES[needs].title },
      projects: users.slice(0, 3).map((project) => project.slug),
      projectCount: users.length,
      tokenProblem: on ? null : (tokenProblems.get(slug) ?? null),
    };
  });
  features.push({
    ...describeFeature('email', { customDomainRoutes: false }),
    name: 'email',
    on: getPlatformCapabilities(env).email,
    needs: null,
    projects: [],
    projectCount: 0,
    tokenProblem: null,
  });
  const signsInWith = (kind: string) =>
    authentication.methods.some((method) => method.kind === kind && method.enabled);
  return {
    features,
    readOnlyReason: settings.readOnlyReason,
    events,
    signIn: { github: signsInWith('github'), google: signsInWith('google') },
    tokensUrl: apiTokensUrl(env),
  };
}

/** The page that sets custom domains up. Unlike the Features page, it asks Cloudflare each time. */
export async function loadCustomDomains(context: Context<ApiEnv>) {
  const { env } = context;
  const [{ features, readOnlyReason }, setup] = await Promise.all([
    readPlatformFeatureSettings(context.get('db'), env),
    readCustomDomainSetup(env, readBudgetFor(context)),
  ]);
  const feature: FeatureRowData = {
    ...describeFeature('customDomains', { customDomainRoutes: usesCustomDomainRoutes(env) }),
    name: platformFeatureSlug('customDomains'),
    on: features.some(({ name, on }) => name === 'customDomains' && on),
    needs: null,
    projects: [],
    projectCount: 0,
    tokenProblem: null,
  };
  return {
    feature,
    setup,
    links: setup && customDomainSetupLinks(env, setup),
    /** The API serves these pages and sign-in too, so all three have the hostname of this request. */
    apiHostname: new URL(context.req.url).hostname,
    readOnlyReason,
    tokensUrl: apiTokensUrl(env),
  };
}

function apiTokensUrl(env: Pick<ApiEnv['Bindings'], 'CF_ACCOUNT_ID'>): string {
  return `https://dash.cloudflare.com/?to=/${encodeURIComponent(env.CF_ACCOUNT_ID)}/api-tokens`;
}

function describeFeature(name: PlatformCapabilityName, options: { customDomainRoutes: boolean }) {
  const { title, group, summary, cost, planLimit, projectLimit, warning, whenOff } =
    PLATFORM_FEATURES[name];
  if (!group || !summary) {
    throw new Error(`The Features page has no description of ${name}.`);
  }
  return {
    capability: name,
    title,
    group,
    summary,
    permissions: [
      ...new Set(platformFeatureTokenChecks(name, options).map(({ permission }) => permission)),
    ],
    cost: cost
      ? `${cost[0].toUpperCase()}${cost.slice(1)}.`
      : `Cloudflare bills the platform’s account. ${planLimit ? 'Plans can limit what a project uses.' : `Plans don’t limit ${title}, so one busy project can run up the bill.`}`,
    projectLimit: projectLimit ?? null,
    warning: warning ?? null,
    whenOff: whenOff ?? null,
  };
}

/**
 * The features whose last token check failed. The audit log has every check: one that Cloudflare
 * refused, one without an answer, and later ones that passed, also when something else then kept the
 * feature off.
 */
async function readTokenProblems(db: DbOrTx): Promise<ReadonlyMap<string, FeatureTokenProblem>> {
  const { rows } = await db.execute<{ feature: string; http_status: number }>(sql`
    SELECT feature, http_status FROM (
      SELECT DISTINCT ON (feature) feature, http_status FROM (
        SELECT split_part(action, '/', 2) AS feature, http_status, created_at
        FROM operator_events
        WHERE action LIKE 'features/%'
          AND (status = 'success'
            OR http_status IN (${TOKEN_PERMISSION_MISSING_STATUS}, ${TOKEN_CHECK_FAILED_STATUS}, ${ACCOUNT_NOT_READY_STATUS}))
      ) AS checks
      ORDER BY feature, created_at DESC
    ) AS last_checks
    WHERE http_status IN (${TOKEN_PERMISSION_MISSING_STATUS}, ${TOKEN_CHECK_FAILED_STATUS})
  `);
  return new Map(
    rows.map((row) => [
      row.feature,
      row.http_status === TOKEN_PERMISSION_MISSING_STATUS ? 'missing' : 'unchecked',
    ]),
  );
}

/** The last three changes and failed attempts. A check that passed changed nothing. */
async function readFeatureEvents(db: DbOrTx): Promise<ReadonlyArray<FeatureEventData>> {
  const { rows } = await db.execute<{
    id: string;
    login: string;
    feature: string;
    state: string;
    status: string;
    http_status: number | null;
    at: string;
  }>(sql`
    SELECT id, login, split_part(action, '/', 2) AS feature, target::jsonb ->> 'state' AS state,
      status, http_status, to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at
    FROM operator_events
    WHERE action LIKE 'features/%' AND status <> 'pending'
      AND NOT (action LIKE 'features/%/check' AND status = 'success')
    ORDER BY created_at DESC, id DESC
    LIMIT 3
  `);
  return rows.map(({ id, login, feature, state, status, http_status: httpStatus, at }) => ({
    id,
    login,
    title: featureTitle(feature),
    on: state === 'on',
    outcome:
      status === 'success'
        ? 'changed'
        : httpStatus !== null && httpStatus < 500
          ? 'refused'
          : 'failed',
    at,
  }));
}

/** An event can name a feature that this version doesn't have. */
function featureTitle(slug: string): string {
  const name = PLATFORM_CAPABILITY_NAMES.find((entry) => platformFeatureSlug(entry) === slug);
  return name ? PLATFORM_FEATURES[name].title : slug;
}
