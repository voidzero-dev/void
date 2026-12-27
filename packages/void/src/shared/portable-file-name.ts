/** Characters that Windows allows in no file name, and how each is written instead. */
const FORBIDDEN = /["*:<>?\\|]/g;
const ESCAPES = '22|2A|3A|3C|3E|3F|5C|7C';
/** A `%` that would read as one of these, or as its own escape. */
const AMBIGUOUS_PERCENT = new RegExp(`%(?=25|${ESCAPES})`, 'g');
const ESCAPED = new RegExp(`%25(?=25|${ESCAPES})|%(?:${ESCAPES})`, 'g');

/** A path under a name that every system can store: `a?b.html` becomes `a%3Fb.html`. */
export function portableFileName(path: string): string {
  return path
    .replaceAll(AMBIGUOUS_PERCENT, '%25')
    .replaceAll(FORBIDDEN, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** The path that `portableFileName()` was given. */
export function readPortableFileName(name: string): string {
  return name.replaceAll(ESCAPED, (escape) =>
    String.fromCharCode(Number.parseInt(escape.slice(1), 16)),
  );
}
