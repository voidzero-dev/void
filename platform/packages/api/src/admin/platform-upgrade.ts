import type { PlatformInstallationManifest } from '@void/platform';
import type { Context } from 'hono';
import { getPlatformCapabilities } from '../capabilities.ts';
import type { ApiEnv } from '../env.ts';
import { compareVersions } from '../middleware/cli-version.ts';
import {
  findDirectUpgrade,
  isDailyVersionCheckOn,
  readVersionCheck,
} from '../platform-version-check.ts';
import type { NewerPlatformRelease, PlatformVersionCheck } from '../platform-version-check.ts';
import { readPlatformInstallation } from './platform-status.ts';

type AdminContext = Pick<Context<ApiEnv>, 'env' | 'get'>;

/** npm answered recently enough to say that no newer version exists. */
const UP_TO_DATE_FOR_MS = 48 * 60 * 60 * 1000;

/** What every admin page gets to show that a new version is out. */
export type NewPlatformVersion = Readonly<{
  version: string;
  publishedAt: string;
  platformVersion: string;
}>;

/** The version line and the npm card on the Platform status page. */
export type PlatformVersionStatus = Readonly<{
  platformVersion: string;
  upToDate: boolean;
  askedAt: string | null;
  answeredAt: string | null;
  daily: boolean;
}>;

export type PlatformUpgradeNote = Readonly<{
  kind: 'new' | 'fixed' | 'afterwards';
  title: string;
  description: string;
  version: string;
}>;

/** Everything the upgrade page shows. */
export type PlatformUpgrade = NewPlatformVersion &
  Readonly<{
    installationSlug: string;
    /** A rollback or the administrator's own build. The installation record can't tell them apart. */
    installedWithRuntimeFlag: boolean;
    /** False when no published version can follow this one directly. */
    direct: boolean;
    /** A newer version than the one on the page, which the platform can't upgrade to directly. */
    laterVersion: string | null;
    /** `null` when the release doesn't say which database schema it has. */
    databaseChanges: boolean | null;
    notes: ReadonlyArray<PlatformUpgradeNote>;
    versionsWithoutNotes: ReadonlyArray<string>;
  }>;

type FoundUpgrade = Readonly<{
  check: PlatformVersionCheck;
  installation: PlatformInstallationManifest;
  installedWithRuntimeFlag: boolean;
  direct: boolean;
  release: NewerPlatformRelease;
}>;

/** A paused platform is in the middle of a change, so it offers no other one. */
function runningVersion(context: AdminContext): string | null {
  const { PLATFORM_INSTALLATION_ID, PLATFORM_VERSION } = context.env;
  return PLATFORM_INSTALLATION_ID && PLATFORM_VERSION && !context.get('platformTrafficPaused')
    ? PLATFORM_VERSION
    : null;
}

async function findUpgrade(context: AdminContext): Promise<FoundUpgrade | null> {
  const platformVersion = runningVersion(context);
  const check = platformVersion && (await readVersionCheck(context.get('db'), platformVersion));
  const newest = check && check.releases.find((release) => !release.deprecated);
  if (!newest) {
    return null;
  }
  const installation = await readPlatformInstallation(context);
  const installedWithRuntimeFlag = installation.runtime?.source === 'custom';
  const direct = findDirectUpgrade(check.releases, {
    platformVersion,
    schemaDigest: installation.databaseSchemaDigest,
  });
  return {
    check,
    installation,
    installedWithRuntimeFlag,
    direct: !!direct,
    release: direct ?? newest,
  };
}

export async function loadNewPlatformVersion(
  context: AdminContext,
): Promise<NewPlatformVersion | null> {
  try {
    const found = await findUpgrade(context);
    return (
      found && {
        version: found.release.version,
        publishedAt: found.release.publishedAt,
        platformVersion: found.check.platformVersion,
      }
    );
  } catch (error) {
    // Every admin page asks, and a notice must not take one down.
    console.error('[admin] could not read the new platform version:', error);
    return null;
  }
}

export async function loadPlatformVersionStatus(
  context: AdminContext,
): Promise<PlatformVersionStatus | null> {
  const platformVersion = runningVersion(context);
  if (!platformVersion) {
    return null;
  }
  const db = context.get('db');
  const check = await readVersionCheck(db, platformVersion);
  const answeredAt = check?.answeredAt ?? null;
  return {
    platformVersion,
    upToDate:
      !!check &&
      !!answeredAt &&
      check.releases.every((release) => release.deprecated) &&
      Date.now() - Date.parse(answeredAt) < UP_TO_DATE_FOR_MS,
    askedAt: check?.askedAt ?? null,
    answeredAt,
    daily: await isDailyVersionCheckOn(db),
  };
}

export async function loadPlatformUpgrade(context: AdminContext): Promise<PlatformUpgrade | null> {
  const found = await findUpgrade(context);
  if (!found) {
    return null;
  }
  const { check, installation, installedWithRuntimeFlag, direct, release } = found;
  const capabilities: Readonly<Record<string, boolean | undefined>> = getPlatformCapabilities(
    context.env,
  );
  // An upgrade that skips versions brings the changes of each one.
  const included = check.releases.filter(
    ({ version }) => (compareVersions(version, release.version) ?? 0) <= 0,
  );
  const notes = (['new', 'fixed', 'afterwards'] as const).flatMap((kind) =>
    included.flatMap(({ upgrade, version }) =>
      (upgrade?.[kind] ?? [])
        // A capability that this version doesn't know isn't `false`, so its notes stay.
        .filter(({ when }) => when === undefined || capabilities[when] !== false)
        .map(({ title, description }) => ({ kind, title, description, version })),
    ),
  );
  const newest = check.releases.find(({ deprecated }) => !deprecated);
  return {
    version: release.version,
    publishedAt: release.publishedAt,
    platformVersion: check.platformVersion,
    installationSlug: installation.deployment.installationSlug,
    installedWithRuntimeFlag,
    direct,
    laterVersion: newest && newest !== release ? newest.version : null,
    databaseChanges:
      release.upgrade && installation.databaseSchemaDigest
        ? release.upgrade.schemaDigest !== installation.databaseSchemaDigest
        : null,
    notes,
    versionsWithoutNotes: included.filter(({ upgrade }) => !upgrade).map(({ version }) => version),
  };
}
