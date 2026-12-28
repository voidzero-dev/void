import { isRecord } from '@void/deploy-core';
import { sql } from 'drizzle-orm';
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
import type { GenericSchema, InferOutput } from 'valibot';
import type { DbOrTx } from './db.ts';
import { compareVersions } from './middleware/cli-version.ts';
import { publishedNotesSchema, releaseCompatibilitySchema } from './platform-release-notes.ts';
import type {
  PlatformReleaseCompatibility,
  PlatformReleaseNotes,
} from './platform-release-notes.ts';
import { getPlatformSetting, setPlatformSetting } from './platform-settings.ts';
import { platformSettings } from './schema.ts';

const RELEASES_URL = 'https://registry.npmjs.org/@void/platform';
const CLI_RELEASES_URL = 'https://registry.npmjs.org/void';
const RELEASES_TIMEOUT_MS = 10_000;
/** The hourly job starts a few seconds early or late, so a full day would skip an hour each day. */
const DAILY_CHECK_AFTER_MS = 23 * 60 * 60 * 1000;

/** The last request and the last answer. They are apart, so a request can't undo an answer. */
const REQUEST_SETTING = 'version-check-request';
const ANSWER_SETTING = 'version-check-answer';
const DAILY_SETTING = 'version-check-daily';

/** A stable version on npm that is newer than the one this platform runs. */
export type NewerPlatformRelease = Readonly<{
  version: string;
  publishedAt: string;
  /** Whether npm has the CLI of this version too, and its maintainers warn against neither. */
  installable: boolean;
  /** `null` for a version published without them, or with one that can't be read. */
  notes: PlatformReleaseNotes | null;
  /** `null` for a version published without it. Read apart from the notes, so they can't hide it. */
  compatibility: PlatformReleaseCompatibility | null;
}>;

/** What npm said the last time it answered. */
export type PlatformVersionAnswer = Readonly<{
  /** The version that asked. After an upgrade or a rollback, `releases` is about another version. */
  platformVersion: string;
  /** When the platform sent the request. */
  askedAt: string;
  /** Newest first. */
  releases: ReadonlyArray<NewerPlatformRelease>;
}>;

const newerRelease = object({
  version: string(),
  publishedAt: pipe(string(), isoTimestamp()),
  installable: boolean(),
  notes: fallback(nullable(publishedNotesSchema), null),
  compatibility: fallback(nullable(releaseCompatibilitySchema), null),
});
const npmPlatform = object({
  time: record(string(), unknown()),
  versions: record(string(), unknown()),
});
const npmCli = object({ versions: record(string(), unknown()) });
/** A version with another format may have saved the records before a rollback. */
const savedRequest = fallback(
  nullable(object({ platformVersion: string(), askedAt: string() })),
  null,
);
const savedAnswer = fallback(
  nullable(object({ platformVersion: string(), askedAt: string(), releases: array(newerRelease) })),
  null,
);

/** A hyphen in the build metadata, as in `1.21.1+acme-3`, doesn't make a prerelease. */
function isPrerelease(version: string): boolean {
  return version.split('+', 1)[0].includes('-');
}

/** An administrator's own build can have any version, such as `acme-main`. */
export function isComparableVersion(platformVersion: string): boolean {
  return compareVersions(platformVersion, platformVersion) !== null;
}

function isNewer(version: string, platformVersion: string): boolean {
  const order = compareVersions(version, platformVersion);
  // `compareVersions` ignores prerelease suffixes, and 1.22.0 follows 1.22.0-beta.1.
  return order !== null && (order > 0 || (order === 0 && isPrerelease(platformVersion)));
}

async function fetchFromNpm<Schema extends GenericSchema>(
  url: string,
  accept: string,
  schema: Schema,
): Promise<InferOutput<Schema>> {
  const response = await fetch(url, {
    headers: { Accept: accept },
    signal: AbortSignal.timeout(RELEASES_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`npm answered with status ${response.status}`);
  }
  return parse(schema, await response.json());
}

/**
 * Adds nothing about the platform to the requests: no version, installation ID or name. Cloudflare
 * adds a `CF-Worker` header with the zone that owns the Worker, so npm can see that domain.
 *
 * The CLI installs a platform version and depends on it, so npm gets the CLI last. Until then,
 * or when that upload fails, nobody can run the command for the version.
 */
async function fetchNewerReleases(platformVersion: string): Promise<Array<NewerPlatformRelease>> {
  const [{ time, versions }, { versions: cliVersions }] = await Promise.all([
    fetchFromNpm(RELEASES_URL, 'application/json', npmPlatform),
    // npm's short form, which has no publish times or custom fields.
    fetchFromNpm(CLI_RELEASES_URL, 'application/vnd.npm.install-v1+json', npmCli),
  ]);
  return Object.entries(versions)
    .filter(([version]) => !isPrerelease(version) && isNewer(version, platformVersion))
    .flatMap(([version, published]) => {
      if (!isRecord(published)) {
        return [];
      }
      const cliVersion = cliVersions[version];
      // Read one by one, so a version with a wrong field doesn't hide the others.
      const release = safeParse(newerRelease, {
        version,
        publishedAt: time[version],
        installable: !published.deprecated && isRecord(cliVersion) && !cliVersion.deprecated,
        notes: published.voidUpgrade,
        compatibility: published.voidUpgrade,
      });
      return release.success ? [release.output] : [];
    })
    .sort((left, right) => compareVersions(right.version, left.version) ?? 0);
}

export async function readVersionAnswer(
  db: DbOrTx,
  platformVersion: string,
): Promise<PlatformVersionAnswer | null> {
  const answer = parse(savedAnswer, await getPlatformSetting(db, ANSWER_SETTING));
  return answer?.platformVersion === platformVersion ? answer : null;
}

/** When this version last asked npm, also when npm didn't answer. */
export async function readLastVersionRequest(
  db: DbOrTx,
  platformVersion: string,
): Promise<string | null> {
  const request = parse(savedRequest, await getPlatformSetting(db, REQUEST_SETTING));
  return request?.platformVersion === platformVersion ? request.askedAt : null;
}

/**
 * Asks npm now. The time is saved before the request, so the request counts for the day whatever
 * happens to it. An answer is saved unless a later request already has one: npm can answer the
 * hourly job after it answered **Check now**.
 */
export async function checkForNewVersion(db: DbOrTx, platformVersion: string): Promise<void> {
  if (!isComparableVersion(platformVersion)) {
    return;
  }
  const askedAt = new Date().toISOString();
  await setPlatformSetting(db, REQUEST_SETTING, { platformVersion, askedAt });
  const releases = await fetchNewerReleases(platformVersion).catch((error: unknown) => {
    console.error('[version-check] npm did not answer:', error);
    return null;
  });
  if (releases) {
    const value: PlatformVersionAnswer = { platformVersion, askedAt, releases };
    await db
      .insert(platformSettings)
      .values({ key: ANSWER_SETTING, value })
      .onConflictDoUpdate({
        target: platformSettings.key,
        set: { value, updated_at: sql`now()` },
        setWhere: sql`COALESCE(${platformSettings.value}->>'askedAt', '') <= ${askedAt}`,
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
  const askedAt = await readLastVersionRequest(db, platformVersion);
  if (!askedAt || Date.now() - Date.parse(askedAt) >= DAILY_CHECK_AFTER_MS) {
    await checkForNewVersion(db, platformVersion);
  }
}

/** The database's schema and the version, as the CLI compares them before an upgrade. */
type UpgradeSource = Readonly<{ platformVersion: string; schemaDigest: string | null }>;

/**
 * Whether the CLI would upgrade the platform straight to the release. A release without the data
 * counts as possible, because the CLI checks again before it changes anything.
 */
function upgradesDirectly({ compatibility }: NewerPlatformRelease, source: UpgradeSource): boolean {
  if (!compatibility || !source.schemaDigest) {
    return true;
  }
  return (
    compatibility.schemaDigest === source.schemaDigest ||
    !!compatibility.upgradesFrom[source.schemaDigest]?.includes(source.platformVersion)
  );
}

/** The newest release that the platform can upgrade to directly. */
export function findDirectUpgrade(
  releases: ReadonlyArray<NewerPlatformRelease>,
  source: UpgradeSource,
): NewerPlatformRelease | undefined {
  return releases.find((release) => release.installable && upgradesDirectly(release, source));
}
