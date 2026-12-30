/** Spaces and comments, which can be between any two words. */
export const GAP: string = String.raw`(?:\s|/\*(?:[^*]|\*(?!/))*\*/|//[^\n]*\n)`;

/**
 * What looks like the declaration of a type, also in a comment or a string. In `declare global`, an
 * export list declares global types.
 */
const DECLARATION = new RegExp(
  [
    String.raw`\b(?:interface|class|enum|namespace|module)${GAP}+[\w$]+`,
    String.raw`\btype${GAP}+[\w$]+${GAP}*[<=]`,
    String.raw`\bimport${GAP}+(?:type${GAP}+)?[\w$]+${GAP}*=`,
    String.raw`\bexport${GAP}*(?:type${GAP}*)?\{[^}]*\}`,
  ].join('|'),
  'g',
);

/** The names in everything that looks like the declaration of a type. */
export function findDeclaredNames(source: string): Array<string> {
  return Array.from(source.matchAll(DECLARATION), ([text]) => text.match(/[\w$]+/g) ?? []).flat();
}
