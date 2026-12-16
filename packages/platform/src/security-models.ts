/**
 * The only list of models a security scan can run on, shared by the platform API and the
 * CLI. Prices are list prices in USD per million tokens; an unpriced model cannot be picked.
 */

/** How the scanner runs a model (spec §8.1). Stored on `security_scans.engine`. */
export type SecurityEngine = 'void_loop' | 'agent_sdk' | 'codex_sdk';

/** Who runs the model. `workers-ai` is Cloudflare; the others are reached through AI Gateway. */
export type SecurityModelHost = 'workers-ai' | 'openai' | 'anthropic';

/** Hosts checked one by one by probe check 5 and named in the provider notice. */
export type SecurityThirdPartyHost = 'openai' | 'anthropic';

export type SecurityRefusalRisk = 'low' | 'medium' | 'medium-high';

export const SECURITY_MODEL_IDS = [
  '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
  '@cf/zai-org/glm-5.3',
  'openai/gpt-6.1-terra',
  'openai/gpt-6.2-sol',
  'anthropic/claude-sonnet-5.5',
  'anthropic/claude-opus-5.5',
] as const;

export type SecurityModelId = (typeof SECURITY_MODEL_IDS)[number];

/** The installation default when the policy names none. */
export const DEFAULT_SECURITY_MODEL: SecurityModelId = '@cf/deepseek-ai/deepseek-v4.1-flash-1214';

export type SecurityModelPrice = Readonly<{
  /** USD per million input tokens. */
  inputUsdPerMillion: number;
  /** USD per million output tokens. */
  outputUsdPerMillion: number;
  /**
   * USD per million input tokens read from the prompt cache, when the model lists a
   * cached-input price. Without it, cached input costs the plain input price.
   */
  cachedInputUsdPerMillion?: number;
}>;

export type SecurityModel = Readonly<{
  id: SecurityModelId;
  host: SecurityModelHost;
  engine: SecurityEngine;
  /** Zero data retention listed in the AI Gateway catalog. */
  zeroDataRetention: boolean;
  refusalRisk: SecurityRefusalRisk;
  /** `null` until the list price is known; the model cannot be picked without it. */
  price: SecurityModelPrice | null;
}>;

/** In `SECURITY_MODEL_IDS` order, so the first `@cf/*` entry is the fallback model. */
export const SECURITY_MODELS: ReadonlyArray<SecurityModel> = [
  {
    id: '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
    host: 'workers-ai',
    engine: 'void_loop',
    zeroDataRetention: true,
    refusalRisk: 'low',
    // Workers AI catalog (model page), 2026-12-15.
    price: { inputUsdPerMillion: 0.3, outputUsdPerMillion: 1.2, cachedInputUsdPerMillion: 0.006 },
  },
  {
    id: '@cf/zai-org/glm-5.3',
    host: 'workers-ai',
    engine: 'void_loop',
    zeroDataRetention: true,
    refusalRisk: 'low',
    // Workers AI catalog (ai/models/search), 2026-11-18.
    price: { inputUsdPerMillion: 1.4, outputUsdPerMillion: 4.4, cachedInputUsdPerMillion: 0.26 },
  },
  {
    id: 'openai/gpt-6.1-terra',
    host: 'openai',
    engine: 'codex_sdk',
    zeroDataRetention: true,
    refusalRisk: 'medium-high',
    // AI Gateway catalog, short-context price, 2026-12-14.
    price: { inputUsdPerMillion: 1, outputUsdPerMillion: 5, cachedInputUsdPerMillion: 0.05 },
  },
  {
    id: 'openai/gpt-6.2-sol',
    host: 'openai',
    engine: 'codex_sdk',
    zeroDataRetention: true,
    refusalRisk: 'medium-high',
    // AI Gateway catalog, short-context price, 2026-12-14.
    price: { inputUsdPerMillion: 2, outputUsdPerMillion: 10, cachedInputUsdPerMillion: 0.1 },
  },
  {
    id: 'anthropic/claude-sonnet-5.5',
    host: 'anthropic',
    engine: 'agent_sdk',
    zeroDataRetention: true,
    refusalRisk: 'medium',
    // AI Gateway catalog, 2026-12-14. The model proxy bills Anthropic cache reads at the
    // input price, so no cached-input price is listed.
    price: { inputUsdPerMillion: 2, outputUsdPerMillion: 10 },
  },
  {
    id: 'anthropic/claude-opus-5.5',
    host: 'anthropic',
    engine: 'agent_sdk',
    zeroDataRetention: true,
    refusalRisk: 'medium',
    // AI Gateway catalog, 2026-12-14.
    price: { inputUsdPerMillion: 4, outputUsdPerMillion: 20 },
  },
];

/** Display names used in the provider notice and in copy. */
export const SECURITY_PROVIDER_NAMES: Readonly<Record<SecurityModelHost, string>> = {
  'workers-ai': 'Cloudflare',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
};

/**
 * Version of the provider notice text below. Bump it when the text changes: a stored
 * acceptance with an older version no longer counts, so admins and projects are asked again.
 */
export const SECURITY_PROVIDER_NOTICE_VERSION = 1;

/** Input token ceiling for pricing the automatic scan reserve. */
export const SECURITY_RESERVE_INPUT_TOKENS = 1_200_000;
export const SECURITY_RESERVE_OUTPUT_TOKENS = 120_000;

export function isSecurityModelId(value: unknown): value is SecurityModelId {
  return SECURITY_MODEL_IDS.some((id) => id === value);
}

/** A model ID an earlier release listed; scans claimed before the rename still run on it. */
export type RenamedSecurityModelId =
  | '@cf/deepseek-ai/deepseek-v4.1-flash-1017'
  | 'openai/gpt-6.1-sol';

/**
 * Each renamed ID mapped to the model that replaced it. Saved policies, project picks and
 * scans claimed before an upgrade keep the old ID, so a platform rolled back to that release
 * still reads them; readers map them with `currentSecurityModelId`.
 */
const RENAMED_SECURITY_MODEL_IDS: Readonly<Record<RenamedSecurityModelId, SecurityModelId>> = {
  // Workers AI serves 1017 as 1214 from 2026-12-28, at the same price.
  '@cf/deepseek-ai/deepseek-v4.1-flash-1017': '@cf/deepseek-ai/deepseek-v4.1-flash-1214',
  'openai/gpt-6.1-sol': 'openai/gpt-6.2-sol',
};

export function isRenamedSecurityModelId(value: unknown): value is RenamedSecurityModelId {
  if (typeof value !== 'string') {
    return false;
  }
  return Object.hasOwn(RENAMED_SECURITY_MODEL_IDS, value);
}

/** The listed model a saved ID stands for: itself, the model that replaced it, or `null`. */
export function currentSecurityModelId(value: unknown): SecurityModelId | null {
  if (isSecurityModelId(value)) {
    return value;
  }
  return isRenamedSecurityModelId(value) ? RENAMED_SECURITY_MODEL_IDS[value] : null;
}

/** Every ID a saved row may hold for `id`: the ID itself and the IDs renamed to it. */
export function securityModelSavedIds(id: SecurityModelId): ReadonlyArray<string> {
  const renamed = Object.entries(RENAMED_SECURITY_MODEL_IDS).filter(([, to]) => to === id);
  return [id, ...renamed.map(([from]) => from)];
}

export function getSecurityModel(id: SecurityModelId): SecurityModel {
  const model = SECURITY_MODELS.find((entry) => entry.id === id);
  if (!model) {
    throw new Error(`Unknown security model: ${id}.`);
  }
  return model;
}

/** Third-party host of a model, or `null` for Cloudflare-hosted models. */
export function securityModelThirdPartyHost(id: SecurityModelId): SecurityThirdPartyHost | null {
  const host = getSecurityModel(id).host;
  return host === 'workers-ai' ? null : host;
}

export function isThirdPartySecurityModel(id: SecurityModelId): boolean {
  return securityModelThirdPartyHost(id) !== null;
}

/**
 * A model is listed but not pickable while its price is unknown: the spend meter and
 * the caps need a price for every model that can run.
 */
export function isSecurityModelPriced(id: SecurityModelId): boolean {
  return getSecurityModel(id).price !== null;
}

/**
 * Up to three badges for the picker (spec §8.2); the refusal badge only when refusal
 * risk is not low.
 */
export function securityModelBadges(id: SecurityModelId): ReadonlyArray<string> {
  const model = getSecurityModel(id);
  const badges = [
    model.host === 'workers-ai' ? 'Cloudflare-hosted' : 'Third-party',
    model.zeroDataRetention ? 'Zero data retention' : 'No ZDR listed',
  ];
  if (model.refusalRisk !== 'low') {
    badges.push('May refuse security reviews');
  }
  return badges;
}

// Prices are kept as whole nano-dollars per token (USD per million × 1000), so costs
// add up in integers and a sum of many calls does not drift.
function nanoUsdPerToken(usdPerMillion: number): number {
  return Math.round(usdPerMillion * 1000);
}

function assertTokenCount(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a nonnegative safe integer.`);
  }
}

/**
 * Cost at the model's list price in whole nano-dollars; `cachedInputTokens` is the part of
 * `inputTokens` read from the prompt cache. `null` when the model has no price.
 */
export function securityModelCostNanoUsd(
  id: SecurityModelId,
  inputTokens: number,
  outputTokens: number,
  cachedInputTokens = 0,
): number | null {
  assertTokenCount(inputTokens, 'inputTokens');
  assertTokenCount(outputTokens, 'outputTokens');
  assertTokenCount(cachedInputTokens, 'cachedInputTokens');
  const price = getSecurityModel(id).price;
  if (!price) {
    return null;
  }
  const cached = Math.min(cachedInputTokens, inputTokens);
  return (
    (inputTokens - cached) * nanoUsdPerToken(price.inputUsdPerMillion) +
    cached * nanoUsdPerToken(price.cachedInputUsdPerMillion ?? price.inputUsdPerMillion) +
    outputTokens * nanoUsdPerToken(price.outputUsdPerMillion)
  );
}

/** The same cost in USD. `null` when the model has no price. */
export function securityModelCostUsd(
  id: SecurityModelId,
  inputTokens: number,
  outputTokens: number,
): number | null {
  const nano = securityModelCostNanoUsd(id, inputTokens, outputTokens);
  return nano === null ? null : nano / 1_000_000_000;
}

/**
 * Anthropic's 5-minute cache writes cost 1.25 times the input price. The scanner's Agent SDK
 * writes only those: it uses an API key, replaces its environment and loads no settings files
 * (security-scanner engines/claude.ts). If it ever asks for 1-hour writes (2×), raise this.
 */
export function securityEstimateInputTokens(id: SecurityModelId, tokens: number): number {
  assertTokenCount(tokens, 'tokens');
  return getSecurityModel(id).host === 'anthropic' ? tokens + Math.ceil(tokens / 4) : tokens;
}

/** The amount reserved at scan start in USD, or `null` for an unpriced model. */
export function securityScanReserveUsd(
  id: SecurityModelId,
  limits: Readonly<{
    maxInputTokens: number;
    maxOutputTokens: number;
    maxScanUsd?: number | null;
  }> = {
    maxInputTokens: SECURITY_RESERVE_INPUT_TOKENS,
    maxOutputTokens: SECURITY_RESERVE_OUTPUT_TOKENS,
  },
): number | null {
  const inputTokens = Math.min(limits.maxInputTokens, SECURITY_RESERVE_INPUT_TOKENS);
  const defaultUsd = securityModelCostUsd(
    id,
    securityEstimateInputTokens(id, inputTokens),
    limits.maxOutputTokens,
  );
  return defaultUsd === null ? null : (limits.maxScanUsd ?? defaultUsd);
}

/**
 * The provider notice (spec §8.3), shown before a third-party model is used. The same
 * text goes to the admin panel, the CLI and the project page. Changing it needs a
 * `SECURITY_PROVIDER_NOTICE_VERSION` bump.
 */
export function securityProviderNotice(host: SecurityThirdPartyHost): ReadonlyArray<string> {
  const provider = SECURITY_PROVIDER_NAMES[host];
  return [
    `This model is run by ${provider}, not by Cloudflare.`,
    `Scans with this model send this project's changed code, the files it uses from this project, past findings and comments to ${provider} through Cloudflare AI Gateway. ${provider}'s own usage policy and safety filters apply.`,
    `${provider} may refuse to review code that looks security-related, even when the review is harmless. A refused scan shows as Refused, never as passed, and records no findings. The next deploy's scan covers the same changes.`,
    `${provider} may keep request data for a limited time, for example for abuse checks. Cloudflare-hosted models (@cf/…) do not keep or train on your code.`,
    'Scans run only on code this project deploys. Pick this model only if you own the code or may have it reviewed.',
    'Policies: anthropic.com/legal/aup · openai.com/policies/usage-policies · developers.cloudflare.com/workers-ai/platform/data-usage',
  ];
}

/** Why a scan does not run on the project's own pick (the platform API sends it as `pickProblem`). */
export type SecurityPickProblem = 'blocked' | 'unknown' | 'notice' | 'unavailable';

/**
 * The model line note when the project's pick does not run (spec §8.2), shared by the
 * project page and the CLI: `your pick openai/gpt-6.2-sol is blocked by the platform admin`.
 */
export function securityPickProblemNote(pick: string, problem: SecurityPickProblem): string {
  switch (problem) {
    case 'blocked':
      return `your pick ${pick} is blocked by the platform admin`;
    case 'unknown':
      return `your pick ${pick} is not offered on this platform any more`;
    case 'notice':
      return `your pick ${pick} waits for the provider notice: void project security model ${pick} --accept-provider-notice`;
    case 'unavailable':
      return `your pick ${pick} cannot run on this platform now`;
  }
}
