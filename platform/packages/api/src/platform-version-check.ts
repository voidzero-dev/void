import {
  array,
  boolean,
  fallback,
  nullable,
  object,
  optional,
  parse,
  record,
  string,
  unknown,
} from 'valibot';
import type { DbOrTx } from './db.ts';
import { compareVersions } from './middleware/cli-version.ts';
import { platformReleaseUpgradeSchema } from './platform-release-notes.ts';
import type { PlatformReleaseUpgrade } from './platform-release-notes.ts';
import { getPlatformSetting, setPlatformSetting } from './platform-settings.ts';

const RELEASES_URL = 'https://registry.npmjs.org/@void/platform';
const RELEASES_TIMEOUT_MS = 10_000;
/** The hourly job starts a few seconds early or late, so a full day would skip an hour each day. */
const DAILY_CHECK_AFTER_MS = 23 * 60 * 60 * 1000;

const CHECK_SETTING = 'version-check';
const DAILY_SETTING = 'version-check-daily';

/** A stable version on npm that is newer than the one this platform runs. */
export type NewerPlatformRelease = Readonly<{
  version: string;
  publishedAt: string;
  /** npm marks a version as deprecated when its maintainers warn against it. */
  deprecated: boolean;
  /** `null` for a version published without the `voidUpgrade` field. */
  upgrade: PlatformReleaseUpgrade | null;
}>;

/** What npm said the last time it answered, and when the platform last asked. */
export type PlatformVersionCheck = Readonly<{
  /** The version that asked. After an upgrade or a rollback, `releases` is about another version. */
  platformVersion: string;
  askedAt: string;
  answeredAt: string | null;
  /** Newest first. */
  releases: ReadonlyArray<NewerPlatformRelease>;
}>;

const releaseUpgrade = fallback(nullable(platformReleaseUpgradeSchema), null);
const npmPackage = object({
  time: record(string(), string()),
  versions: record(
    string(),
    object({ deprecated: optional(unknown()), voidUpgrade: optional(releaseUpgrade, null) }),
  ),
});
/** A version with another format may have saved the record before a rollback. */
const savedCheck = fallback(
  nullable(
    object({
      platformVersion: string(),
      askedAt: string(),
      answeredAt: nullable(string()),
      releases: array(
        object({
          version: string(),
          publishedAt: string(),
          deprecated: boolean(),
          upgrade: releaseUpgrade,
        }),
      ),
    }),
  ),
  null,
);

function isNewer(version: string, platformVersion: string): boolean {
  const order = compareVersions(version, platformVersion) ?? 0;
  // `compareVersions` ignores prerelease suffixes, and 1.22.0 follows 1.22.0-beta.1.
  return order > 0 || (order === 0 && platformVersion.includes('-'));
}

/** Sends nothing about the platform: no version, installation ID, name or domain. */
async function fetchNewerReleases(platformVersion: string): Promise<Array<NewerPlatformRelease>> {
  const response = await fetch(RELEASES_URL, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(RELEASES_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`npm answered with status ${response.status}`);
  }
  const { time, versions } = parse(npmPackage, await response.json());
  return Object.entries(versions)
    .filter(([version]) => !version.includes('-') && isNewer(version, platformVersion))
    .map(([version, { deprecated, voidUpgrade }]) => ({
      version,
      publishedAt: time[version],
      deprecated: !!deprecated,
      upgrade: voidUpgrade,
    }))
    .sort((left, right) => compareVersions(right.version, left.version) ?? 0);
}

export async function readVersionCheck(
  db: DbOrTx,
  platformVersion: string,
): Promise<PlatformVersionCheck | null> {
  const check = parse(savedCheck, await getPlatformSetting(db, CHECK_SETTING));
  return check?.platformVersion === platformVersion ? check : null;
}

/** Asks npm now. When npm doesn't answer, keeps what it said before. */
export async function checkForNewVersion(db: DbOrTx, platformVersion: string): Promise<void> {
  const previous = await readVersionCheck(db, platformVersion);
  const askedAt = new Date().toISOString();
  const releases = await fetchNewerReleases(platformVersion).catch((error: unknown) => {
    console.error('[version-check] npm did not answer:', error);
    return null;
  });
  await setPlatformSetting(db, CHECK_SETTING, {
    platformVersion,
    askedAt,
    answeredAt: releases ? askedAt : (previous?.answeredAt ?? null),
    releases: releases ?? previous?.releases ?? [],
  });
}

export async function isDailyVersionCheckOn(db: DbOrTx): Promise<boolean> {
  return (await getPlatformSetting(db, DAILY_SETTING)) !== false;
}

export function setDailyVersionCheck(db: DbOrTx, on: boolean): Promise<void> {
  return setPlatformSetting(db, DAILY_SETTING, on);
}

/** The hourly job calls this. A failed request counts too, so npm gets one request a day. */
export async function runDailyVersionCheck(db: DbOrTx, platformVersion: string): Promise<void> {
  if (!(await isDailyVersionCheckOn(db))) {
    return;
  }
  const check = await readVersionCheck(db, platformVersion);
  if (!check || Date.now() - Date.parse(check.askedAt) >= DAILY_CHECK_AFTER_MS) {
    await checkForNewVersion(db, platformVersion);
  }
}

/** The database's schema and the version, as the CLI compares them before an upgrade. */
type UpgradeSource = Readonly<{ platformVersion: string; schemaDigest: string | null }>;

/**
 * Whether the CLI would upgrade the platform straight to the release. A release without the data
 * counts as possible, because the CLI checks again before it changes anything.
 */
function upgradesDirectly({ upgrade }: NewerPlatformRelease, source: UpgradeSource): boolean {
  if (!upgrade || !source.schemaDigest) {
    return true;
  }
  return (
    upgrade.schemaDigest === source.schemaDigest ||
    !!upgrade.upgradesFrom[source.schemaDigest]?.includes(source.platformVersion)
  );
}

/** The newest release that the platform can upgrade to directly. */
export function findDirectUpgrade(
  releases: ReadonlyArray<NewerPlatformRelease>,
  source: UpgradeSource,
): NewerPlatformRelease | undefined {
  return releases.find((release) => !release.deprecated && upgradesDirectly(release, source));
}
