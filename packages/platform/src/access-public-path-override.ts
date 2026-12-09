import { isRecord } from './validate.ts';

/** Feature-preview opt-in for Cloudflare Access destination public path overrides. */
const ACCESS_PUBLIC_PATH_OVERRIDES_PREVIEW_ENV = 'VOID_PREVIEW_ACCESS_PUBLIC_PATH_OVERRIDES';

export const PLATFORM_HEALTH_PATH = '/health';

export type PlatformAccessHealthMode = 'public-path-override';

export type AccessPublicPathOverride = Readonly<{
  behavior: 'public';
  path_pattern: string;
}>;

export type AccessPublicDestination = Readonly<{
  type: 'public';
  uri: string;
  overrides?: ReadonlyArray<AccessPublicPathOverride>;
}>;

export type ParsedAccessDestinationOverride = Readonly<{
  behavior: string;
  path_pattern: string;
}>;

export type ParsedAccessPublicDestination = Readonly<{
  uri: string;
  overrides: ReadonlyArray<ParsedAccessDestinationOverride>;
}>;

export function isAccessPublicPathOverridesPreviewEnabled(
  env: Readonly<Record<string, string | undefined>> | undefined = typeof process !== 'undefined'
    ? process.env
    : undefined,
): boolean {
  return env?.[ACCESS_PUBLIC_PATH_OVERRIDES_PREVIEW_ENV] === '1';
}

export function platformHealthPublicPathOverride(): AccessPublicPathOverride {
  return {
    behavior: 'public',
    path_pattern: PLATFORM_HEALTH_PATH,
  };
}

export function platformHealthPublicDestination(hostname: string): AccessPublicDestination {
  const normalized = hostname.trim();
  if (
    !normalized ||
    normalized.includes('*') ||
    normalized.includes('/') ||
    normalized.includes('://') ||
    /\s/.test(normalized)
  ) {
    throw new Error(`Invalid dispatch health hostname: ${hostname}`);
  }
  return {
    type: 'public',
    uri: normalized,
    overrides: [platformHealthPublicPathOverride()],
  };
}

export function parseAccessDestinationOverrides(
  value: unknown,
): ReadonlyArray<ParsedAccessDestinationOverride> {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error('Cloudflare returned invalid Access destination overrides.');
  }
  return value.map((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.behavior !== 'string' ||
      !entry.behavior ||
      typeof entry.path_pattern !== 'string' ||
      !entry.path_pattern
    ) {
      throw new Error('Cloudflare returned an invalid Access destination override entry.');
    }
    return {
      behavior: entry.behavior,
      path_pattern: entry.path_pattern,
    };
  });
}

export function extractAccessPublicDestinations(
  application: Readonly<Record<string, unknown>>,
): ReadonlyArray<ParsedAccessPublicDestination> {
  const result: Array<ParsedAccessPublicDestination> = [];
  const seenLower = new Set<string>();
  const rawDestinations = Array.isArray(application.destinations) ? application.destinations : [];
  for (const entry of rawDestinations) {
    if (!isRecord(entry) || entry.type !== 'public' || typeof entry.uri !== 'string') {
      continue;
    }
    const overrides = parseAccessDestinationOverrides(entry.overrides);
    seenLower.add(entry.uri.toLowerCase());
    result.push({ uri: entry.uri, overrides });
  }
  if (
    typeof application.domain === 'string' &&
    application.domain &&
    !seenLower.has(application.domain.toLowerCase())
  ) {
    result.push({ uri: application.domain, overrides: [] });
  }
  return result;
}

function canonicalOverrides(
  overrides: ReadonlyArray<ParsedAccessDestinationOverride> | undefined,
): ReadonlyArray<string> {
  if (!overrides?.length) {
    return [];
  }
  return [...overrides].map((entry) => `${entry.behavior}\0${entry.path_pattern}`).sort();
}

/**
 * Strict comparison of public destinations and their `overrides[]` on a Void-managed
 * self-hosted Access application. Rejects missing or silently stripped overrides,
 * extra/widened overrides, and non-public destinations.
 */
export function sameAccessPublicDestinations(
  application: Readonly<Record<string, unknown>>,
  expected: ReadonlyArray<AccessPublicDestination>,
): boolean {
  if (
    application.destinations !== undefined &&
    (!Array.isArray(application.destinations) ||
      application.destinations.some(
        (entry) => !isRecord(entry) || entry.type !== 'public' || typeof entry.uri !== 'string',
      ))
  ) {
    return false;
  }
  const actual = extractAccessPublicDestinations(application);
  const expectedByUri = new Map<string, ReadonlyArray<string>>();
  for (const entry of expected) {
    expectedByUri.set(entry.uri, canonicalOverrides(entry.overrides));
  }
  if (actual.length !== expectedByUri.size) {
    return false;
  }
  const seenActual = new Set<string>();
  for (const entry of actual) {
    if (seenActual.has(entry.uri)) {
      return false;
    }
    seenActual.add(entry.uri);
    const wanted = expectedByUri.get(entry.uri);
    if (!wanted) {
      return false;
    }
    const got = canonicalOverrides(entry.overrides);
    if (got.length !== wanted.length || !wanted.every((value, index) => value === got[index])) {
      return false;
    }
  }
  return true;
}

function wildcardMatchesHostname(pattern: string, hostname: string): boolean {
  const host = pattern.split('/')[0] ?? '';
  if (!host.includes('*')) {
    return false;
  }
  const regex = new RegExp(
    '^' +
      host
        .split('*')
        .map((part) => part.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`))
        .join('.*') +
      '$',
    'i',
  );
  return regex.test(hostname);
}

/**
 * Verify that an existing (operator-managed) Access application exposes exact
 * `/health` via a public path override on `hostname`, without exposing any
 * wildcard or broader path on `hostname`. Returns an error description, or null
 * when valid.
 */
export function verifyExternalHealthPublicPathOverride(
  application: Readonly<Record<string, unknown>>,
  hostname: string,
): string | null {
  if (application.type !== 'self_hosted') {
    return `The Access application covering ${hostname} must be a self-hosted application.`;
  }
  const targetHost = hostname.toLowerCase();
  const destinations = extractAccessPublicDestinations(application);
  for (const entry of destinations) {
    const uriLower = entry.uri.toLowerCase();
    if (entry.overrides.length > 0 && wildcardMatchesHostname(entry.uri, hostname)) {
      return `The Access application covering ${hostname} must not attach public path overrides to wildcard destination ${entry.uri}.`;
    }
    if (entry.overrides.length > 0 && uriLower.startsWith(`${targetHost}/`)) {
      return `The Access application covering ${hostname} must attach the override to exact hostname ${hostname}, not path destination ${entry.uri}.`;
    }
  }
  const exactMatches = destinations.filter((entry) => entry.uri.toLowerCase() === targetHost);
  if (exactMatches.length === 0) {
    return `The Access application must include exact destination ${hostname} with a public path override for ${PLATFORM_HEALTH_PATH}.`;
  }
  if (exactMatches.length > 1) {
    return `The Access application lists duplicate destinations for ${hostname}. Remove duplicate entries and leave a single exact ${PLATFORM_HEALTH_PATH} override.`;
  }
  const exact = exactMatches[0];
  if (
    exact.overrides.length !== 1 ||
    exact.overrides[0]?.behavior !== 'public' ||
    exact.overrides[0]?.path_pattern !== PLATFORM_HEALTH_PATH
  ) {
    return `The public path override on ${hostname} must cover only exact ${PLATFORM_HEALTH_PATH}.`;
  }
  return null;
}

export function formatManualPublicPathOverrideInstructions(
  hostname: string,
  options?: Readonly<{ accountName?: string; resumeCommand?: string }>,
): string {
  const account = options?.accountName
    ? `account ${JSON.stringify(options.accountName)}`
    : 'your Cloudflare account';
  return [
    `To configure the exact ${PLATFORM_HEALTH_PATH} public path override manually in ${account}:`,
    '1. Open Zero Trust → Access controls → Applications → Edit the covering self-hosted application → Destinations.',
    `2. Ensure exact destination ${hostname} is listed (do not add the override to a wildcard destination).`,
    `3. Under Public path overrides, select Manage public paths, add ${PLATFORM_HEALTH_PATH}, select Apply, and save the application.`,
    options?.resumeCommand
      ? `4. Resume: ${options.resumeCommand}`
      : '4. Rerun your platform command to verify and continue.',
    'Keep account-wide Default-Deny enabled; Void’s private probe token still protects this endpoint.',
  ].join('\n');
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Computes the deterministic Cloudflare Access application name created by the
 * CLI installer for legacy dispatch `/health` Bypass exceptions.
 *
 * Shared by the CLI (`platform-access-health.ts`) and API (`zero-trust/state.ts`)
 * so the API can verify ownership via `PLATFORM_OWNERSHIP_MARKER` and retire
 * CLI-owned legacy Bypass apps during public path override migration.
 */
export async function platformInstallerHealthAccessAppName(
  input: Readonly<{
    installationId: string;
    ownershipNonce: string;
    destination: string;
  }>,
): Promise<string> {
  const destinationHash = (await sha256Hex(input.destination)).slice(0, 12);
  const key = `health-dispatch-${destinationHash}`;
  const nonce = (await sha256Hex(`void-access-health:${input.ownershipNonce}`)).slice(0, 32);
  return `void-${input.installationId}-${key}`.slice(0, 90) + '-' + nonce.slice(0, 16);
}
