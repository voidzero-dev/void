import { isRecord } from '@void/deploy-core';
import {
  array,
  boolean,
  fallback,
  isoTimestamp,
  nullable,
  object,
  parse,
  pipe,
  record,
  safeParse,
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

const newerRelease = object({
  version: string(),
  publishedAt: pipe(string(), isoTimestamp()),
  deprecated: boolean(),
  upgrade: fallback(nullable(platformReleaseUpgradeSchema), null),
});
const npmPackage = object({
  time: record(string(), unknown()),
  versions: record(string(), unknown()),
});
/** A version with another format may have saved the record before a rollback. */
const savedCheck = fallback(
  nullable(
    object({
      platformVersion: string(),
      askedAt: string(),
      answeredAt: nullable(string()),
      releases: array(newerRelease),
    }),
  ),
  null,
);

function isNewer(version: string, platformVersion: string): boolean {
  const order = compareVersions(version, platformVersion);
  // `compareVersions` ignores prerelease suffixes, and 1.22.0 follows 1.22.0-beta.1.
  return order !== null && (order > 0 || (order === 0 && platformVersion.includes('-')));
}

/**
 * Adds nothing about the platform to the request: no version, installation ID or name. Cloudflare
 * adds a `CF-Worker` header with the zone that owns the Worker, so npm can see that domain.
 */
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
    .flatMap(([version, published]) => {
      if (!isRecord(published)) {
        return [];
      }
      // Read one by one, so a version with a wrong field doesn't hide the others.
      const release = safeParse(newerRelease, {
        version,
        publishedAt: time[version],
        deprecated: !!published.deprecated,
        upgrade: published.voidUpgrade,
      });
      return release.success ? [release.output] : [];
    })
    .sort((left, right) => compareVersions(right.version, left.version) ?? 0);
}

export async function readVersionCheck(
  db: DbOrTx,
  platformVersion: string,
): Promise<PlatformVersionCheck | null> {
  const check = parse(savedCheck, await getPlatformSetting(db, CHECK_SETTING));
  return check?.platformVersion === platformVersion ? check : null;
}

/**
 * Asks npm now. The time is saved before the request, so the request counts for the day whatever
 * happens to it. When npm doesn't answer, that leaves the last answer as it is, also one that
 * another check got in the meantime.
 */
export async function checkForNewVersion(db: DbOrTx, platformVersion: string): Promise<void> {
  const askedAt = new Date().toISOString();
  const previous = await readVersionCheck(db, platformVersion);
  await setPlatformSetting(db, CHECK_SETTING, {
    platformVersion,
    askedAt,
    answeredAt: previous?.answeredAt ?? null,
    releases: previous?.releases ?? [],
  });
  const releases = await fetchNewerReleases(platformVersion).catch((error: unknown) => {
    console.error('[version-check] npm did not answer:', error);
    return null;
  });
  if (releases) {
    await setPlatformSetting(db, CHECK_SETTING, {
      platformVersion,
      askedAt,
      answeredAt: askedAt,
      releases,
    });
  }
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
