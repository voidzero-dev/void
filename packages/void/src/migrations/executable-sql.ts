import { tokenizeSql } from '@void/deploy-core';

/** Blank out comments, strings and quoted identifiers, keeping offsets stable. */
export function getExecutableSql(sql: string): string {
  let out = '';
  for (const segment of tokenizeSql(sql)) {
    if (segment.kind === 'sql') {
      out += sql.slice(segment.start, segment.end);
    } else {
      out += ' '.repeat(segment.end - segment.start);
    }
  }
  return out;
}
