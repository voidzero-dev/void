import type { PlatformInstallationManifest } from '@void/platform';
import type { Context } from 'hono';
import { getPlatformCapabilities } from '../capabilities.ts';
import type { ApiEnv } from '../env.ts';
import {
  findDirectUpgrade,
  isComparableVersion,
  isDailyVersionCheckOn,
  readLastVersionRequest,
  readVersionAnswer,
} from '../platform-version-check.ts';
import type { NewerPlatformRelease, PlatformVersionAnswer } from '../platform-version-check.ts';
import { readPlatformInstallation, runningPlatformVersion } from './platform-status.ts';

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
  /** Whether Void can compare the version with the releases on npm. */
  comparable: boolean;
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
    /** Several installations can have the same slug, so the command names this one by its ID. */
    installationId: string;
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
  answer: PlatformVersionAnswer;
  installation: PlatformInstallationManifest;
  installedWithRuntimeFlag: boolean;
  direct: boolean;
  release: NewerPlatformRelease;
}>;

async function findUpgrade(context: AdminContext): Promise<FoundUpgrade | null> {
  const platformVersion = runningPlatformVersion(context);
  const answer = platformVersion && (await readVersionAnswer(context.get('db'), platformVersion));
  const newest = answer && answer.releases.find((release) => release.installable);
  if (!newest) {
    return null;
  }
  const installation = await readPlatformInstallation(context);
  const installedWithRuntimeFlag = installation.runtime?.source === 'custom';
  const direct = findDirectUpgrade(answer.releases, {
    platformVersion,
    schemaDigest: installation.databaseSchemaDigest,
  });
  return {
    answer,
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
        platformVersion: found.answer.platformVersion,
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
  const platformVersion = runningPlatformVersion(context);
  if (!platformVersion) {
    return null;
  }
  const db = context.get('db');
  const answer = await readVersionAnswer(db, platformVersion);
  return {
    platformVersion,
    comparable: isComparableVersion(platformVersion),
    upToDate:
      !!answer &&
      answer.releases.every((release) => !release.installable) &&
      Date.now() - Date.parse(answer.askedAt) < UP_TO_DATE_FOR_MS,
    askedAt: await readLastVersionRequest(db, platformVersion),
    answeredAt: answer?.askedAt ?? null,
    daily: await isDailyVersionCheckOn(db),
  };
}

export async function loadPlatformUpgrade(context: AdminContext): Promise<PlatformUpgrade | null> {
  const found = await findUpgrade(context);
  if (!found) {
    return null;
  }
  const { answer, installation, installedWithRuntimeFlag, direct, release } = found;
  const capabilities: Readonly<Record<string, boolean | undefined>> = getPlatformCapabilities(
    context.env,
  );
  // An upgrade that skips versions brings the changes of each one.
  const included = answer.releases.slice(answer.releases.indexOf(release));
  const notes = (['new', 'fixed', 'afterwards'] as const).flatMap((kind) =>
    included.flatMap(({ notes: published, version }) =>
      (published?.[kind] ?? [])
        // A capability that this version doesn't know isn't `false`, so its notes stay.
        .filter(({ when }) => when === undefined || capabilities[when] !== false)
        .map(({ title, description }) => ({ kind, title, description, version })),
    ),
  );
  const newest = answer.releases.find(({ installable }) => installable);
  return {
    version: release.version,
    publishedAt: release.publishedAt,
    platformVersion: answer.platformVersion,
    installationId: installation.id,
    installedWithRuntimeFlag,
    direct,
    laterVersion: newest && newest !== release ? newest.version : null,
    databaseChanges:
      release.compatibility && installation.databaseSchemaDigest
        ? release.compatibility.schemaDigest !== installation.databaseSchemaDigest
        : null,
    notes,
    versionsWithoutNotes: included
      .filter(({ notes: published }) => !published)
      .map(({ version }) => version),
  };
}
