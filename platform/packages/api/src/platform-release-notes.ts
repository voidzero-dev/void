import {
  array,
  check,
  getDotPath,
  minLength,
  object,
  optional,
  pipe,
  record,
  safeParse,
  strictObject,
  string,
} from 'valibot';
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

/** Which platforms can upgrade straight to a version. */
export type PlatformReleaseCompatibility = Readonly<{
  /** The database schema of this version. */
  schemaDigest: string;
  /** The versions that can upgrade straight to this one, by the schema their database has. */
  upgradesFrom: Readonly<Record<string, ReadonlyArray<string>>>;
}>;

/**
 * The `voidUpgrade` field of `@void/platform`'s package.json. The release script writes it, npm
 * returns it with the version, and the platform reads it from there.
 */
export type PlatformReleaseUpgrade = PlatformReleaseNotes & PlatformReleaseCompatibility;

/** PostgreSQL can't save a NUL character or half of a surrogate pair in JSON. */
const text = pipe(
  string(),
  check((value) => !value.includes('\0') && !/\p{Surrogate}/u.test(value), 'Invalid character'),
);
const shownText = pipe(text, minLength(1, 'Expected some text'));
const note = { title: shownText, description: shownText, when: optional(text) };

/** These ignore fields that they don't know, because a later version may add some. */
const publishedNotes = array(object(note));
export const publishedNotesSchema: GenericSchema<unknown, PlatformReleaseNotes> = object({
  new: publishedNotes,
  fixed: publishedNotes,
  afterwards: publishedNotes,
});
export const releaseCompatibilitySchema: GenericSchema<unknown, PlatformReleaseCompatibility> =
  object({
    schemaDigest: text,
    upgradesFrom: record(text, array(text)),
  });

const writtenNotes = array(strictObject(note));
const notesFile = strictObject({
  new: writtenNotes,
  fixed: writtenNotes,
  afterwards: writtenNotes,
});

/** Reads what the release author wrote, and names the field that is wrong. */
export function parsePlatformReleaseNotes(value: unknown): PlatformReleaseNotes {
  const { success, output, issues } = safeParse(notesFile, value);
  if (!success) {
    throw new Error(`${getDotPath(issues[0]) ?? 'the file'}: ${issues[0].message}`);
  }
  return output;
}
