import {
  PLATFORM_CAPABILITY_NAMES,
  PLATFORM_FEATURES,
  platformFeatureNotice,
  platformFeaturePermissions,
  platformFeaturePlanNote,
  platformFeatureSlug,
} from '@void/platform';
import type {
  PlatformCapabilityName,
  PlatformFeatureGroup,
  PlatformFeatureNotice,
  PlatformFeaturePermissions,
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
import { readPlatformFeatureSettings, readTokenProblems } from '../platform-features.ts';
import type { FeatureTokenProblem } from '../platform-features.ts';
import { usesCustomDomainRoutes } from '../provisioning/custom-domain-routes.ts';
import { loadSecurityChrome } from './security-data.ts';

export type FeatureRowData = PlatformFeatureNotice &
  Readonly<{
    capability: PlatformCapabilityName;
    /** The name in requests, such as `ai-search`. */
    name: string;
    title: string;
    group: PlatformFeatureGroup;
    summary: string;
    on: boolean;
    /** Its own setting, which can be on while the feature in `needs` is off. */
    saved: boolean;
    /** The feature that this one is a part of, while that one is off. */
    needs: Readonly<{ capability: PlatformCapabilityName; title: string }> | null;
    /** The slugs of up to three projects that use it, newest deploy first. */
    projects: ReadonlyArray<string>;
    projectCount: number;
    tokenProblem: FeatureTokenProblem | null;
    permissions: PlatformFeaturePermissions;
    /** What Cloudflare's refusal can mean besides a missing permission. */
    planNote: string | null;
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
  const [settings, tokenProblems, events, authentication, securityChrome] = await Promise.all([
    readPlatformFeatureSettings(db, env),
    readTokenProblems(db),
    readFeatureEvents(db),
    getAuthenticationConfiguration(context),
    loadSecurityChrome(context),
  ]);
  const features: Array<FeatureRowData> = settings.features.map(({ name, on, saved, needs }) => {
    const users = settings.projects.get(name) ?? [];
    const slug = platformFeatureSlug(name);
    return {
      ...describeFeature(name, { customDomainRoutes: usesCustomDomainRoutes(env) }),
      name: slug,
      on,
      saved,
      needs: needs && { capability: needs, title: PLATFORM_FEATURES[needs].title },
      projects: users.slice(0, 3).map((project) => project.slug),
      projectCount: users.length,
      tokenProblem: on ? null : (tokenProblems.get(name) ?? null),
    };
  });
  const { email } = getPlatformCapabilities(env);
  features.push({
    ...describeFeature('email', { customDomainRoutes: false }),
    name: 'email',
    on: email,
    saved: email,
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
    /** Turning security audits on or off changes the navigation and the banners. */
    securityChrome,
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
  const on = features.some((entry) => entry.name === 'customDomains' && entry.on);
  const feature: FeatureRowData = {
    ...describeFeature('customDomains', { customDomainRoutes: usesCustomDomainRoutes(env) }),
    name: platformFeatureSlug('customDomains'),
    on,
    saved: on,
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
  const { title, group, summary, whenOff } = PLATFORM_FEATURES[name];
  if (!group || !summary) {
    throw new Error(`The Features page has no description of ${name}.`);
  }
  return {
    capability: name,
    title,
    group,
    summary,
    permissions: platformFeaturePermissions(name, options),
    planNote: platformFeaturePlanNote(name),
    ...platformFeatureNotice(name),
    whenOff: whenOff ?? null,
  };
}

/** The last three changes and failed attempts. A repair and a check that passed changed no setting. */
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
      AND action NOT LIKE 'features/%/repair'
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
