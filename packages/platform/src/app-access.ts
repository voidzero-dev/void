import type { PlatformAccessHealthMode } from './access-public-path-override.ts';
import { isRecord } from './validate.ts';

export const PLATFORM_APP_ACCESS_SETUP_PROOF_PREFIX = 'void-platform-app-access-v1';
/** Uninstall handoff that turns off installer-managed project Zero Trust before any user exists. */
export const PLATFORM_APP_ACCESS_TURN_OFF_PROOF_PREFIX = 'void-platform-app-access-turn-off-v1';

/** Installer handoff. Token values belong only in encrypted recovery and request bodies. */
export type PlatformAppAccessSetup = Readonly<{
  version: 1;
  accountId: string;
  mode: 'public' | 'protected';
  managed: boolean;
  apiToken?: string;
  identityProviderIds: ReadonlyArray<string>;
  policyIds: ReadonlyArray<string>;
  protectedProjectsOnly?: true;
  healthAccessMode?: PlatformAccessHealthMode;
}>;

export function parsePlatformAppAccessSetup(input: unknown): PlatformAppAccessSetup {
  if (!isRecord(input)) {
    throw new Error('Invalid app access setup.');
  }
  if (
    input.version !== 1 ||
    (input.mode !== 'public' && input.mode !== 'protected') ||
    typeof input.managed !== 'boolean' ||
    typeof input.accountId !== 'string' ||
    !input.accountId
  ) {
    throw new Error('Invalid app access setup.');
  }
  const ids = (name: string): Array<string> => {
    const entries = input[name];
    if (
      !Array.isArray(entries) ||
      entries.length > 16 ||
      !entries.every(
        (id: unknown): id is string => typeof id === 'string' && !!id.trim() && id.length <= 128,
      ) ||
      new Set(entries).size !== entries.length
    ) {
      throw new Error(`Invalid app access ${name}.`);
    }
    return [...entries];
  };
  const identityProviderIds = ids('identityProviderIds');
  const policyIds = ids('policyIds');
  if (
    input.mode === 'protected' &&
    (!input.managed || !identityProviderIds.length || !policyIds.length)
  ) {
    throw new Error(
      'Protected apps require identity providers, policies, and an Access-management token.',
    );
  }
  if (input.mode === 'public' && (identityProviderIds.length || policyIds.length)) {
    throw new Error('Public app access cannot include identity policies.');
  }
  if (
    input.managed
      ? typeof input.apiToken !== 'string' ||
        !input.apiToken.trim() ||
        /\s/.test(input.apiToken) ||
        input.apiToken.length > 8192
      : input.apiToken !== undefined
  ) {
    throw new Error(
      'Managed app access requires a token; unmanaged public access must not retain one.',
    );
  }
  if (
    input.protectedProjectsOnly !== undefined &&
    (input.protectedProjectsOnly !== true || input.mode !== 'protected')
  ) {
    throw new Error('Protected-projects-only requires protected app access.');
  }
  if (input.healthAccessMode !== undefined && input.healthAccessMode !== 'public-path-override') {
    throw new Error('Unsupported app access health mode.');
  }
  return {
    version: 1,
    accountId: input.accountId,
    mode: input.mode,
    managed: input.managed,
    ...(typeof input.apiToken === 'string' ? { apiToken: input.apiToken } : {}),
    identityProviderIds,
    policyIds,
    ...(input.protectedProjectsOnly ? { protectedProjectsOnly: true as const } : {}),
    ...(input.healthAccessMode ? { healthAccessMode: input.healthAccessMode } : {}),
  };
}
