import { platformFeatureTokenChecks, readPlatformZone } from '@void/platform';
import type { ReadBudget } from './cloudflare-read-budget.ts';
import type { ApiEnv } from './env.ts';
import { OperatorError } from './operator/common.ts';
import { checkRuntimeToken, runtimeTokenApi } from './platform-features.ts';
import { usesCustomDomainRoutes } from './provisioning/custom-domain-routes.ts';
import { customDomainTarget, readFallbackOrigin } from './provisioning/fallback-origin.ts';
import type { FallbackOrigin } from './provisioning/fallback-origin.ts';
import { lookupPublicDns } from './public-dns.ts';

type SetupCheck = 'done' | 'missing' | 'unchecked';

/** What an administrator has set up in Cloudflare for custom domains, checked just now. */
export type CustomDomainSetup = Readonly<{
  zone: string;
  target: string;
  /** Whether each domain gets a Workers route. A dedicated zone has one route for all of them. */
  customDomainRoutes: boolean;
  /** Each permission as Cloudflare's dashboard names it, and what it is for. */
  permissions: ReadonlyArray<Readonly<{ name: string; use: string; state: SetupCheck }>>;
  /** Whether Cloudflare for SaaS is on for the zone. */
  saas: SetupCheck;
  record: SetupCheck;
  /** What is wrong with the record that exists. */
  recordProblem: string | null;
  /** A fallback origin that isn't the platform's, which Void doesn't replace. */
  otherFallbackOrigin: string | null;
  /** How many of the first three steps are done, in order. The last one turns the feature on. */
  stepsDone: number;
}>;

/** Null on a platform that only has a workers.dev address, which has no zone to set up. */
export async function readCustomDomainSetup(
  env: ApiEnv['Bindings'],
  budget: ReadBudget,
): Promise<CustomDomainSetup | null> {
  const zone = readPlatformZone(env)?.name;
  if (!zone) {
    return null;
  }
  const target = customDomainTarget(env);
  const customDomainRoutes = usesCustomDomainRoutes(env);
  const checks = platformFeatureTokenChecks('customDomains', { customDomainRoutes });
  const [results, record] = await Promise.all([
    Promise.all(checks.map((check) => checkSetupPermission(env, budget, check))),
    checkRecord(target),
  ]);
  const permissions = checks.map(({ permission, read }, index) => ({
    name: permission,
    use: read === 'worker-routes' ? 'one route for each domain' : 'for certificates',
    state: results[index].permission,
  }));
  const saas = results.find((result) => result.saas)?.saas ?? 'unchecked';
  let fallbackOrigin: FallbackOrigin | null = null;
  if (saas === 'done') {
    try {
      await budget.spend(1);
      fallbackOrigin = await readFallbackOrigin(runtimeTokenApi(env, budget), env);
    } catch (error) {
      console.error('[features] reading the fallback origin failed:', error);
    }
  }
  // Cloudflare checks the record when it sets up the fallback origin, and knows better than DNS.
  const rejection =
    fallbackOrigin?.origin === target && fallbackOrigin.status !== 'active'
      ? fallbackOrigin.errors.join(' ')
      : '';
  const recordState = rejection ? 'missing' : record.state;
  const states = [
    permissions.find(({ state }) => state !== 'done')?.state ?? 'done',
    saas,
    recordState,
  ];
  const firstOpen = states.findIndex((state) => state !== 'done');
  return {
    zone,
    target,
    customDomainRoutes,
    permissions,
    saas,
    record: recordState,
    recordProblem: rejection ? `Cloudflare says: ${rejection}` : record.problem,
    otherFallbackOrigin:
      fallbackOrigin && fallbackOrigin.origin !== target ? fallbackOrigin.origin : null,
    stepsDone: firstOpen === -1 ? states.length : firstOpen,
  };
}

/** Reading the custom hostnames needs the permission, and says whether Cloudflare for SaaS is on. */
async function checkSetupPermission(
  env: ApiEnv['Bindings'],
  budget: ReadBudget,
  check: ReturnType<typeof platformFeatureTokenChecks>[number],
): Promise<Readonly<{ permission: SetupCheck; saas?: SetupCheck }>> {
  const readsSaas = check.refuse !== undefined;
  try {
    await budget.spend(1);
    await checkRuntimeToken(env, budget, 'customDomains', check);
    return { permission: 'done', ...(readsSaas ? { saas: 'done' } : {}) };
  } catch (error) {
    const code = error instanceof OperatorError ? error.code : null;
    return code === 'invalid_state'
      ? { permission: 'done', saas: 'missing' }
      : { permission: code === 'token_permission_missing' ? 'missing' : 'unchecked' };
  }
}

/** Cloudflare answers for a proxied record with its own addresses, always with an IPv4 one. */
async function checkRecord(
  target: string,
): Promise<Readonly<{ state: SetupCheck; problem: string | null }>> {
  try {
    if ((await lookupPublicDns(target, 'A')).length > 0) {
      return { state: 'done', problem: null };
    }
    const isUnproxied = (await lookupPublicDns(target, 'AAAA')).length > 0;
    return {
      state: 'missing',
      problem: isUnproxied ? `The record for ${target} exists, but it isn’t proxied.` : null,
    };
  } catch (error) {
    console.error('[features] looking up the custom domain record failed:', error);
    return { state: 'unchecked', problem: null };
  }
}

/** The zone pages of the Cloudflare dashboard where an administrator does the steps. */
export function customDomainSetupLinks(
  env: Pick<ApiEnv['Bindings'], 'CF_ACCOUNT_ID'>,
  { zone }: CustomDomainSetup,
) {
  const dashboard = `https://dash.cloudflare.com/${encodeURIComponent(env.CF_ACCOUNT_ID)}/${encodeURIComponent(zone)}`;
  return { dns: `${dashboard}/dns/records`, saas: `${dashboard}/ssl-tls/custom-hostnames` };
}
