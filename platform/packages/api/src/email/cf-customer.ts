/** Customer Cloudflare API client for email routing and sending. */

import { isRecord } from '@void/deploy-core';
import { CloudflareApiError, readCloudflareEnvelope } from '../provisioning/cloudflare-api.ts';
import {
  RELAY_ACCOUNT_BINDING,
  RELAY_GATEWAY_ORIGIN_BINDING,
  RELAY_INGRESS_BINDING,
  RELAY_SECRET_BINDING,
  RELAY_ZONE_BINDING,
} from './relay-worker.ts';

export const CF_CUSTOMER_API_BASE = 'https://api.cloudflare.com/client/v4';
const LIST_PAGE_SIZE = 50;
const LIST_ENTRY_CAP = 1000;
const LIST_PAGE_CAP = LIST_ENTRY_CAP / LIST_PAGE_SIZE;

/**
 * cfFetch with a customer credential: same envelope handling and typed error,
 * but FormData bodies keep their multipart Content-Type.
 */
async function cfCustomerFetch<T>(
  url: string,
  credential: string,
  init?: RequestInit,
  checkResponse?: (response: Response) => Promise<Response>,
) {
  const headers = new Headers(init?.headers);
  if (!headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${credential}`);
  }
  if (!(init?.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const response = await fetch(url, {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(15_000),
    headers,
  });
  await checkResponse?.(response);
  return readCloudflareEnvelope<T>(response, init?.method ?? 'GET', url);
}

export type CfTokenVerification = Readonly<{
  id: string;
  status: string;
  expires_on?: string | null;
}>;

export type CfCustomerZone = Readonly<{
  id: string;
  name: string;
  account: Readonly<{ id: string }>;
}>;

type RelayScriptUpload = Readonly<{
  /** Module-syntax worker source (RELAY_SOURCE). */
  source: string;
  compatibilityDate: string;
  gatewayOrigin: string;
  accountId: string;
  zoneId: string;
  ingressName: string;
}>;

type CfCatchAllRule = Readonly<{
  enabled: boolean;
  /** The worker name a 'worker' action points at; null for any other action shape. */
  workerName: string | null;
}>;
export type CfEmailRoutingRule = Readonly<{
  enabled: boolean;
  name: string | null;
  addresses: ReadonlyArray<string>;
  id: string | null;
  workerName: string | null;
  /** Only a single literal `to` matcher and a single Worker action can be owned. */
  literalWorker: boolean;
}>;

function parseRoutingRule(value: unknown): CfEmailRoutingRule {
  const rule = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const matchers = Array.isArray(rule.matchers) ? rule.matchers : [];
  const actions = Array.isArray(rule.actions) ? rule.actions : [];
  const addresses = matchers.flatMap((matcher: unknown) => {
    if (!matcher || typeof matcher !== 'object') {
      return [];
    }
    const m = matcher as Record<string, unknown>;
    return m.type === 'literal' && m.field === 'to' && typeof m.value === 'string'
      ? [m.value.toLowerCase()]
      : [];
  });
  const action =
    actions.length === 1 && actions[0] && typeof actions[0] === 'object'
      ? (actions[0] as Record<string, unknown>)
      : null;
  const workerName =
    action?.type === 'worker' &&
    Array.isArray(action.value) &&
    action.value.length === 1 &&
    typeof action.value[0] === 'string'
      ? action.value[0]
      : null;
  return {
    id: typeof rule.id === 'string' && rule.id ? rule.id : null,
    enabled: rule.enabled === true,
    name: typeof rule.name === 'string' ? rule.name : null,
    addresses,
    workerName,
    literalWorker: matchers.length === 1 && addresses.length === 1 && workerName !== null,
  };
}

/** One entry of the sending-subdomain list; name + enabled are required on the wire. */
type CfSendingSubdomain = Readonly<{
  name: string;
  enabled: boolean;
}>;

/** A DNS conflict that Email Sending onboarding reports for a name, from the read-only preview. */
type CfSendingIssue = Readonly<{
  code: string;
  /** The DNS name of the conflicting record, when Cloudflare reports one. */
  name: string | null;
}>;

export type CfCustomerClient = Readonly<{
  /** Verify a user or account token against the zone's authoritative account. */
  verifyToken: (accountId: string) => Promise<CfTokenVerification>;
  /** GET /zones?name= — exact-name match, or null when the credential can't see it. */
  findZone: (name: string) => Promise<CfCustomerZone | null>;
  /**
   * POST /zones/{z}/email/routing/dns. Empty body enables the apex;
   * { name } enables a subdomain (terraform-provider-cloudflare#5890's
   * Support quote; only the GET's `subdomain` query param is deprecated).
   */
  enableRouting: (zoneId: string, name?: string) => Promise<void>;
  /** POST /zones/{z}/email/sending/subdomains — the call wrangler's `email sending enable` makes. */
  onboardSending: (zoneId: string, name: string) => Promise<void>;
  /**
   * GET /zones/{z}/email/sending/subdomains — the onboard_sending
   * idempotency read-back for setup re-runs. Parsed down to name +
   * enabled (both required on the wire); malformed entries are dropped.
   * Throws rather than return a partial list.
   */
  listSendingSubdomains: (zoneId: string) => Promise<ReadonlyArray<CfSendingSubdomain>>;
  /**
   * POST /zones/{z}/email/sending/subdomains/preview — a read-only dry run of onboarding.
   * Returns every issue Cloudflare reports, including records that are only missing.
   */
  previewSending: (zoneId: string, name: string) => Promise<ReadonlyArray<CfSendingIssue>>;
  /** Raw script GET — true when the name is taken in this account, false on 404. */
  relayScriptExists: (accountId: string, scriptName: string) => Promise<boolean>;
  /**
   * PUT /accounts/{a}/workers/scripts/{name} as multipart FormData:
   * a metadata part (main_module + compatibility_date + the plain-text
   * vars) and one module part — the WfP upload shape from routes/deploy.ts
   * minus the dispatch namespace.
   */
  putRelayScript: (
    accountId: string,
    scriptName: string,
    upload: RelayScriptUpload,
  ) => Promise<void>;
  /** PUT .../secrets — the non-namespace variant of putWorkerSecret (project-secrets.ts). */
  putRelaySecret: (accountId: string, scriptName: string, secret: string) => Promise<void>;
  /** Public probe routing for the deployed ingress Worker. */
  getWorkersSubdomain: (accountId: string) => Promise<string>;
  getScriptSubdomainEnabled: (accountId: string, scriptName: string) => Promise<boolean>;
  enableScriptSubdomain: (accountId: string, scriptName: string) => Promise<void>;
  /** PUT catch-all pointing the zone at the relay. `value` is a one-entry array, one action only. */
  setCatchAll: (zoneId: string, relayWorkerName: string) => Promise<void>;
  /**
   * GET catch-all — the ownership read before any write. The catch-all is
   * zone-scoped with no domain parameter, so one PUT can hijack another
   * domain's (or another tool's) inbound; callers must read first and only
   * write what they own. 404 → null.
   */
  getCatchAll: (zoneId: string) => Promise<CfCatchAllRule | null>;
  /** Enabled explicit address rules outrank a zone catch-all. */
  listRoutingRules: (zoneId: string) => Promise<ReadonlyArray<CfEmailRoutingRule>>;
  getRoutingRule: (zoneId: string, ruleId: string) => Promise<CfEmailRoutingRule | null>;
  putLiteralRule: (
    zoneId: string,
    ruleId: string | null,
    input: {
      name: string;
      address: string;
      workerName: string;
    },
  ) => Promise<CfEmailRoutingRule>;
  deleteRoutingRule: (zoneId: string, ruleId: string) => Promise<void>;
  enableSubaddressing: (zoneId: string) => Promise<void>;
  /** PUT catch-all with wrangler's reset shape: one drop action, disabled. */
  resetCatchAll: (zoneId: string) => Promise<void>;
  /**
   * GET /zones/{z}/email/routing. Callers check provider flags by exact value.
   */
  getRoutingSettings: (zoneId: string) => Promise<Record<string, unknown> | null>;
  /** DELETE the relay script. 404 is success — the customer may have deleted it themselves. */
  deleteRelayScript: (accountId: string, scriptName: string) => Promise<void>;
}>;

export type CfCustomerClientOptions = Readonly<{
  /** Runs before every Cloudflare request made with `call`; a throw stops that request. */
  beforeRequest?: () => Promise<void>;
  /**
   * Sees each raw response from `call` before its body is parsed; a throw
   * stops that call. Capped reads pass the read budget's `checkResponse`, so
   * a 429 with any body (plain text, empty) is recorded with its `Retry-After`.
   */
  checkResponse?: (response: Response) => Promise<Response>;
}>;

export function createCfCustomerClient(
  credential: string,
  options: CfCustomerClientOptions = {},
): CfCustomerClient {
  const { beforeRequest, checkResponse } = options;
  const callEnvelope = async <T>(path: string, init?: RequestInit) => {
    await beforeRequest?.();
    return cfCustomerFetch<T>(`${CF_CUSTOMER_API_BASE}${path}`, credential, init, checkResponse);
  };
  const call = async <T>(path: string, init?: RequestInit): Promise<T> =>
    (await callEnvelope<T>(path, init)).result;
  /**
   * Reads every page of a list, up to 1,000 entries. The envelope's page totals say
   * whether another page follows. Without them a full page might be the last, so the
   * next page is read to find out. A page of the wrong shape, or a longer list, throws:
   * callers act on what is absent, so a partial list must never look complete.
   */
  const callList = async (path: string, what: string): Promise<Array<unknown>> => {
    const rows: Array<unknown> = [];
    const exceeded = () =>
      new Error(
        `Cloudflare ${what} list exceeded ${LIST_ENTRY_CAP.toLocaleString('en-US')} entries`,
      );
    // One page past the cap tells a full list from a longer one when totals are missing.
    for (let page = 1; page <= LIST_PAGE_CAP + 1; page++) {
      const { result, result_info: info } = await callEnvelope<unknown>(
        `${path}?page=${page}&per_page=${LIST_PAGE_SIZE}`,
      );
      if (!Array.isArray(result)) {
        throw new Error(`Cloudflare ${what} response was not an array`);
      }
      rows.push(...(result as Array<unknown>));
      const totalPages = typeof info?.total_pages === 'number' ? info.total_pages : undefined;
      const totalCount = typeof info?.total_count === 'number' ? info.total_count : undefined;
      if (
        rows.length > LIST_ENTRY_CAP ||
        (totalCount ?? 0) > LIST_ENTRY_CAP ||
        (totalPages ?? 0) > LIST_PAGE_CAP
      ) {
        throw exceeded();
      }
      const more =
        totalPages !== undefined
          ? page < totalPages
          : totalCount !== undefined
            ? rows.length < totalCount
            : result.length === LIST_PAGE_SIZE;
      if (result.length === 0 || !more) {
        return rows;
      }
    }
    throw exceeded();
  };

  return {
    verifyToken: async (accountId) => {
      try {
        return await call<CfTokenVerification>('/user/tokens/verify');
      } catch (error) {
        if (
          !(error instanceof CloudflareApiError) ||
          (error.status !== 401 && error.status !== 403)
        ) {
          throw error;
        }
        return call<CfTokenVerification>(
          `/accounts/${encodeURIComponent(accountId)}/tokens/verify`,
        );
      }
    },

    findZone: async (name) => {
      const zones = await call<ReadonlyArray<CfCustomerZone>>(
        `/zones?name=${encodeURIComponent(name)}`,
      );
      return zones.find((zone) => zone.name.toLowerCase() === name.toLowerCase()) ?? null;
    },

    enableRouting: async (zoneId, name) => {
      await call(`/zones/${zoneId}/email/routing/dns`, {
        method: 'POST',
        ...(name === undefined ? {} : { body: JSON.stringify({ name }) }),
      });
    },

    onboardSending: async (zoneId, name) => {
      await call(`/zones/${zoneId}/email/sending/subdomains`, {
        method: 'POST',
        body: JSON.stringify({ name }),
      });
    },

    listSendingSubdomains: async (zoneId) => {
      const rows = await callList(
        `/zones/${zoneId}/email/sending/subdomains`,
        'sending subdomains',
      );
      const parsed: Array<CfSendingSubdomain> = [];
      for (const row of rows) {
        if (
          row &&
          typeof row === 'object' &&
          typeof (row as { name?: unknown }).name === 'string'
        ) {
          parsed.push({
            name: (row as { name: string }).name,
            enabled: (row as { enabled?: unknown }).enabled === true,
          });
        }
      }
      return parsed;
    },

    previewSending: async (zoneId, name) => {
      const preview = await call<{ errors?: unknown }>(
        `/zones/${zoneId}/email/sending/subdomains/preview`,
        { method: 'POST', body: JSON.stringify({ name }) },
      );
      const issues: Array<CfSendingIssue> = [];
      for (const row of Array.isArray(preview?.errors) ? (preview.errors as Array<unknown>) : []) {
        if (!row || typeof row !== 'object' || !('code' in row) || typeof row.code !== 'string') {
          continue;
        }
        const existing = (row as { existing?: { name?: unknown } }).existing;
        const multiple = (row as { multiple?: Array<{ name?: unknown }> }).multiple;
        const recordName = existing?.name ?? (Array.isArray(multiple) ? multiple[0]?.name : null);
        issues.push({
          code: row.code,
          name: typeof recordName === 'string' ? recordName : null,
        });
      }
      return issues;
    },

    relayScriptExists: async (accountId, scriptName) => {
      const response = await fetch(
        `${CF_CUSTOMER_API_BASE}/accounts/${accountId}/workers/scripts/${scriptName}`,
        { headers: { Authorization: `Bearer ${credential}` }, signal: AbortSignal.timeout(15_000) },
      );
      if (response.status === 404) {
        return false;
      }
      if (!response.ok) {
        throw new CloudflareApiError(
          `Cloudflare API error: script lookup failed with HTTP ${response.status}`,
          response.status,
        );
      }
      // The answer is the worker's source — the customer's code. Only
      // existence matters; never read it into memory.
      await response.body?.cancel();
      return true;
    },

    putRelayScript: async (accountId, scriptName, upload) => {
      const metadata = {
        main_module: 'index.js',
        compatibility_date: upload.compatibilityDate,
        bindings: [
          {
            type: 'plain_text',
            name: RELAY_GATEWAY_ORIGIN_BINDING,
            text: upload.gatewayOrigin,
          },
          { type: 'plain_text', name: RELAY_ACCOUNT_BINDING, text: upload.accountId },
          { type: 'plain_text', name: RELAY_ZONE_BINDING, text: upload.zoneId },
          {
            type: 'plain_text',
            name: RELAY_INGRESS_BINDING,
            text: upload.ingressName,
          },
        ],
      };
      const formData = new FormData();
      formData.append(
        'metadata',
        new Blob([JSON.stringify(metadata)], { type: 'application/json' }),
      );
      formData.append(
        'index.js',
        new Blob([upload.source], { type: 'application/javascript+module' }),
        'index.js',
      );
      await call(`/accounts/${accountId}/workers/scripts/${scriptName}`, {
        method: 'PUT',
        body: formData,
      });
    },

    putRelaySecret: async (accountId, scriptName, secret) => {
      await call(`/accounts/${accountId}/workers/scripts/${scriptName}/secrets`, {
        method: 'PUT',
        body: JSON.stringify({ name: RELAY_SECRET_BINDING, text: secret, type: 'secret_text' }),
      });
    },

    getWorkersSubdomain: async (accountId) => {
      const result = await call<{ subdomain: string }>(`/accounts/${accountId}/workers/subdomain`);
      if (!result?.subdomain) {
        throw new Error('Cloudflare Workers account subdomain is unavailable');
      }
      return result.subdomain;
    },

    getScriptSubdomainEnabled: async (accountId, scriptName) => {
      const result = await call<{ enabled: boolean }>(
        `/accounts/${accountId}/workers/scripts/${scriptName}/subdomain`,
      );
      return result.enabled === true;
    },

    enableScriptSubdomain: async (accountId, scriptName) => {
      await call(`/accounts/${accountId}/workers/scripts/${scriptName}/subdomain`, {
        method: 'POST',
        body: JSON.stringify({ enabled: true, previews_enabled: false }),
      });
    },

    setCatchAll: async (zoneId, relayWorkerName) => {
      await call(`/zones/${zoneId}/email/routing/rules/catch_all`, {
        method: 'PUT',
        body: JSON.stringify({
          matchers: [{ type: 'all' }],
          actions: [{ type: 'worker', value: [relayWorkerName] }],
          enabled: true,
        }),
      });
    },

    getCatchAll: async (zoneId) => {
      let rule: unknown;
      try {
        rule = await call<unknown>(`/zones/${zoneId}/email/routing/rules/catch_all`);
      } catch (err) {
        if (err instanceof CloudflareApiError && err.status === 404) {
          return null;
        }
        throw err;
      }
      // cfCustomerFetch already unwrapped the envelope's `result`.
      if (!rule || typeof rule !== 'object') {
        return null;
      }
      const actions = (rule as { actions?: unknown }).actions;
      const first: unknown = Array.isArray(actions) && actions.length > 0 ? actions[0] : null;
      const workerName =
        first !== null &&
        typeof first === 'object' &&
        (first as { type?: unknown }).type === 'worker' &&
        Array.isArray((first as { value?: unknown }).value)
          ? (((first as { value: Array<unknown> }).value[0] as string | undefined) ?? null)
          : null;
      return { enabled: (rule as { enabled?: unknown }).enabled === true, workerName };
    },

    listRoutingRules: async (zoneId) => {
      const rows = await callList(`/zones/${zoneId}/email/routing/rules`, 'routing rules');
      return rows.map(parseRoutingRule);
    },

    getRoutingRule: async (zoneId, ruleId) => {
      try {
        return parseRoutingRule(
          await call(`/zones/${zoneId}/email/routing/rules/${encodeURIComponent(ruleId)}`),
        );
      } catch (error) {
        if (error instanceof CloudflareApiError && error.status === 404) {
          return null;
        }
        throw error;
      }
    },
    putLiteralRule: async (zoneId, ruleId, input) =>
      parseRoutingRule(
        await call(
          `/zones/${zoneId}/email/routing/rules${ruleId ? `/${encodeURIComponent(ruleId)}` : ''}`,
          {
            method: ruleId ? 'PUT' : 'POST',
            body: JSON.stringify({
              name: input.name,
              enabled: true,
              matchers: [{ type: 'literal', field: 'to', value: input.address }],
              actions: [{ type: 'worker', value: [input.workerName] }],
            }),
          },
        ),
      ),
    deleteRoutingRule: async (zoneId, ruleId) => {
      try {
        await call(`/zones/${zoneId}/email/routing/rules/${encodeURIComponent(ruleId)}`, {
          method: 'DELETE',
        });
      } catch (error) {
        if (!(error instanceof CloudflareApiError && error.status === 404)) {
          throw error;
        }
      }
    },
    // PATCH changes only plus-address matching; DNS and other zone settings are preserved.
    enableSubaddressing: async (zoneId) => {
      await call(`/zones/${zoneId}/email/routing`, {
        method: 'PATCH',
        body: JSON.stringify({ support_subaddress: true }),
      });
    },

    resetCatchAll: async (zoneId) => {
      await call(`/zones/${zoneId}/email/routing/rules/catch_all`, {
        method: 'PUT',
        body: JSON.stringify({
          matchers: [{ type: 'all' }],
          actions: [{ type: 'drop' }],
          enabled: false,
        }),
      });
    },

    getRoutingSettings: async (zoneId) => {
      const result = await call<unknown>(`/zones/${zoneId}/email/routing`);
      return isRecord(result) ? result : null;
    },

    deleteRelayScript: async (accountId, scriptName) => {
      try {
        await call(`/accounts/${accountId}/workers/scripts/${scriptName}`, { method: 'DELETE' });
      } catch (err) {
        if (err instanceof CloudflareApiError && err.status === 404) {
          return;
        }
        throw err;
      }
    },
  };
}
