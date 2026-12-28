import { array, minLength, object, optional, parse, pipe, record, string } from 'valibot';
import type { GenericSchema } from 'valibot';

export type PlatformReleaseNote = Readonly<{
  title: string;
  description: string;
  /** A capability such as `sandbox`. A platform with that capability off leaves the note out. */
  when?: string;
}>;

/** What the release author writes: what changes, and what to do after the upgrade. */
export type PlatformReleaseNotes = Readonly<
  Record<'new' | 'fixed' | 'afterwards', ReadonlyArray<PlatformReleaseNote>>
>;

/**
 * The `voidUpgrade` field of `@void/platform`'s package.json. The release script writes it, npm
 * returns it with the version, and the platform reads it from there.
 */
export type PlatformReleaseUpgrade = PlatformReleaseNotes &
  Readonly<{
    /** The database schema of this version. */
    schemaDigest: string;
    /** The versions that can upgrade straight to this one, by the schema their database has. */
    upgradesFrom: Readonly<Record<string, ReadonlyArray<string>>>;
  }>;

const noteList = array(
  object({
    title: pipe(string(), minLength(1)),
    description: pipe(string(), minLength(1)),
    when: optional(string()),
  }),
);
const notes = object({ new: noteList, fixed: noteList, afterwards: noteList });

export const platformReleaseUpgradeSchema: GenericSchema<unknown, PlatformReleaseUpgrade> = object({
  ...notes.entries,
  schemaDigest: string(),
  upgradesFrom: record(string(), array(string())),
});

export function parsePlatformReleaseNotes(value: unknown): PlatformReleaseNotes {
  return parse(notes, value);
}
