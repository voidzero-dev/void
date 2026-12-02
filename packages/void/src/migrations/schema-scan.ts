import { readFileSync } from 'node:fs';

/**
 * Small source scanners for `void db upgrade`. They read schema files as tokens (strings,
 * template literals, and comments are skipped), so a call inside a comment or a string does not
 * count, and nothing runs the schema.
 */

type Token = {
  kind: 'ident' | 'string' | 'punct' | 'other';
  /** The identifier, the string's value, or the punctuation character. */
  value: string;
  line: number;
  start: number;
  end: number;
};

function isIdentStart(char: string): boolean {
  return (
    (char >= 'a' && char <= 'z') ||
    (char >= 'A' && char <= 'Z') ||
    char === '_' ||
    char === '$' ||
    char > '\u007f'
  );
}

function isIdentPart(char: string): boolean {
  return isIdentStart(char) || (char >= '0' && char <= '9');
}

function tokenize(source: string): Array<Token> {
  const tokens: Array<Token> = [];
  let line = 1;
  let i = 0;
  const advanceTo = (stop: number): void => {
    for (let j = i; j < stop; j++) {
      if (source[j] === '\n') {
        line++;
      }
    }
    i = stop;
  };
  while (i < source.length) {
    const char = source[i];
    const next = source[i + 1];
    if (char === '\n') {
      line++;
      i++;
    } else if (char === ' ' || char === '\t' || char === '\r') {
      i++;
    } else if (char === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      i = end === -1 ? source.length : end;
    } else if (char === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      advanceTo(end === -1 ? source.length : end + 2);
    } else if (char === '"' || char === "'") {
      const start = i;
      const startLine = line;
      let value = '';
      let j = i + 1;
      while (j < source.length && source[j] !== char && source[j] !== '\n') {
        if (source[j] === '\\') {
          j++;
        }
        value += source[j] ?? '';
        j++;
      }
      i = Math.min(j + 1, source.length);
      tokens.push({ kind: 'string', value, line: startLine, start, end: i });
    } else if (char === '`') {
      const start = i;
      const startLine = line;
      let j = i + 1;
      let depth = 0;
      while (j < source.length) {
        const c = source[j];
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (depth === 0 && c === '`') {
          break;
        }
        if (c === '$' && source[j + 1] === '{') {
          depth++;
          j += 2;
          continue;
        }
        if (depth > 0 && c === '}') {
          depth--;
        } else if (depth > 0 && c === '{') {
          depth++;
        }
        j++;
      }
      advanceTo(Math.min(j + 1, source.length));
      tokens.push({ kind: 'other', value: '`', line: startLine, start, end: i });
    } else if (isIdentStart(char)) {
      let j = i + 1;
      while (j < source.length && isIdentPart(source[j])) {
        j++;
      }
      tokens.push({ kind: 'ident', value: source.slice(i, j), line, start: i, end: j });
      i = j;
    } else if (char >= '0' && char <= '9') {
      let j = i + 1;
      while (j < source.length && (isIdentPart(source[j]) || source[j] === '.')) {
        j++;
      }
      tokens.push({ kind: 'other', value: source.slice(i, j), line, start: i, end: j });
      i = j;
    } else {
      tokens.push({ kind: 'punct', value: char, line, start: i, end: i + 1 });
      i++;
    }
  }
  return tokens;
}

const CLOSERS = new Map([
  ['(', ')'],
  ['[', ']'],
  ['{', '}'],
]);

/** The index of each bracket's partner, both ways. Unbalanced brackets have none. */
function matchBrackets(tokens: Array<Token>): Map<number, number> {
  const pairs = new Map<number, number>();
  const open: Array<number> = [];
  for (const [index, token] of tokens.entries()) {
    if (token.kind !== 'punct') {
      continue;
    }
    if (CLOSERS.has(token.value)) {
      open.push(index);
    } else if (token.value === ')' || token.value === ']' || token.value === '}') {
      const opener = open.at(-1);
      if (opener !== undefined && CLOSERS.get(tokens[opener].value) === token.value) {
        open.pop();
        pairs.set(opener, index);
        pairs.set(index, opener);
      }
    }
  }
  return pairs;
}

function isPunct(token: Token | undefined, value: string): boolean {
  return token?.kind === 'punct' && token.value === value;
}

/** Split the tokens between `open` and its closer at top-level commas. */
function splitArguments(
  tokens: Array<Token>,
  pairs: Map<number, number>,
  open: number,
): Array<[number, number]> {
  const close = pairs.get(open) ?? open;
  const parts: Array<[number, number]> = [];
  let partStart = open + 1;
  for (let i = open + 1; i < close; i++) {
    const partner = pairs.get(i);
    if (partner !== undefined && partner > i) {
      i = partner;
    } else if (isPunct(tokens[i], ',')) {
      parts.push([partStart, i]);
      partStart = i + 1;
    }
  }
  if (partStart < close) {
    parts.push([partStart, close]);
  }
  return parts;
}

function snakeCase(name: string): string {
  let result = '';
  for (let index = 0; index < name.length; index++) {
    const char = name[index];
    const lower = char.toLowerCase();
    result += index > 0 && char !== lower ? `_${lower}` : lower;
  }
  return result;
}

type ColumnEntry = {
  key: string;
  /** Database names the column may have: its explicit name, or the key (as is, and snake_case). */
  names: Array<string>;
  start: number;
  end: number;
};

type TableScope = { name: string; open: number; close: number; columns: Array<ColumnEntry> };

/**
 * The `{` that opens a table's columns when the argument at `at` is `{ ... }` or a callback
 * that returns one: `(t) => ({ ... })`, `t => ({ ... })`, or `(t) => { return { ... }; }`.
 */
function columnsObjectAt(
  tokens: Array<Token>,
  pairs: Map<number, number>,
  at: number,
): number | undefined {
  if (isPunct(tokens[at], '{')) {
    return at;
  }
  let arrow: number;
  if (isPunct(tokens[at], '(')) {
    const close = pairs.get(at);
    if (close === undefined) {
      return undefined;
    }
    arrow = close + 1;
  } else if (tokens[at]?.kind === 'ident') {
    arrow = at + 1;
  } else {
    return undefined;
  }
  if (!isPunct(tokens[arrow], '=') || !isPunct(tokens[arrow + 1], '>')) {
    return undefined;
  }
  const body = arrow + 2;
  if (isPunct(tokens[body], '(') && isPunct(tokens[body + 1], '{')) {
    return body + 1;
  }
  if (!isPunct(tokens[body], '{')) {
    return undefined;
  }
  // A block body: the object its top-level `return` gives.
  const end = pairs.get(body) ?? body;
  for (let i = body + 1; i < end; i++) {
    const partner = pairs.get(i);
    if (tokens[i].kind === 'ident' && tokens[i].value === 'return') {
      const value = isPunct(tokens[i + 1], '(') ? i + 2 : i + 1;
      return isPunct(tokens[value], '{') ? value : undefined;
    }
    if (partner !== undefined && partner > i) {
      i = partner;
    }
  }
  return undefined;
}

/**
 * `<x>Table('name', columns, ...)` calls, with their columns. `columns` is an object of
 * `key: builder('db_name')...` entries, or a callback returning one with `key: t.builder(...)`.
 */
function findTables(tokens: Array<Token>, pairs: Map<number, number>): Array<TableScope> {
  const tables: Array<TableScope> = [];
  for (let i = 0; i + 2 < tokens.length; i++) {
    const token = tokens[i];
    if (
      token.kind !== 'ident' ||
      !token.value.endsWith('Table') ||
      !isPunct(tokens[i + 1], '(') ||
      tokens[i + 2].kind !== 'string'
    ) {
      continue;
    }
    const open = i + 1;
    const close = pairs.get(open);
    if (close === undefined) {
      continue;
    }
    const columns: Array<ColumnEntry> = [];
    const object = isPunct(tokens[i + 3], ',') ? columnsObjectAt(tokens, pairs, i + 4) : undefined;
    if (object !== undefined) {
      for (const [start, end] of splitArguments(tokens, pairs, object)) {
        const key = tokens[start];
        if ((key.kind !== 'ident' && key.kind !== 'string') || !isPunct(tokens[start + 1], ':')) {
          continue;
        }
        // Skip a `t.` (or longer) prefix, so `t.text('email')` reads like `text('email')`.
        let builder = start + 2;
        while (
          tokens[builder]?.kind === 'ident' &&
          isPunct(tokens[builder + 1], '.') &&
          tokens[builder + 2]?.kind === 'ident'
        ) {
          builder += 2;
        }
        const builderArg = tokens[builder + 2];
        const explicit =
          tokens[builder]?.kind === 'ident' &&
          isPunct(tokens[builder + 1], '(') &&
          builderArg?.kind === 'string'
            ? builderArg.value
            : undefined;
        columns.push({
          key: key.value,
          names: explicit === undefined ? [key.value, snakeCase(key.value)] : [explicit],
          start,
          end,
        });
      }
    }
    tables.push({ name: tokens[i + 2].value, open, close, columns });
  }
  return tables;
}

function collapse(text: string): string {
  let result = '';
  let space = false;
  for (const char of text) {
    if (char === ' ' || char === '\n' || char === '\t' || char === '\r') {
      space = result.length > 0;
      continue;
    }
    if (space) {
      result += ' ';
      space = false;
    }
    result += char;
  }
  return result;
}

/** A schema call that declares a unique constraint, and the index that replaces it. */
export type UniqueConstraintCall = {
  file: string;
  line: number;
  /** The call as written, for example `.unique()` or `unique('name').on(t.a, t.b)`. */
  call: string;
  /** The names drizzle-kit 0.x gave its unique index. */
  names: Array<string>;
  /** The replacement for one name, with `uniqueIndex`. */
  replacement: (name: string) => string;
};

/**
 * Every `.unique(...)` column call and table-level `unique(...).on(...)` call in `source`, with
 * the names drizzle-kit 0.x gave the unique index it created for each:
 *
 *   .unique()                → <table>_<column>_unique
 *   .unique('name')          → name
 *   unique('name').on(...)   → name
 *   unique().on(t.a, t.b)    → <table>_<a>_<b>_unique
 */
export function scanUniqueConstraintCalls(
  file: string,
  source: string,
): Array<UniqueConstraintCall> {
  const tokens = tokenize(source);
  const pairs = matchBrackets(tokens);
  const tables = findTables(tokens, pairs);
  const tableAt = (index: number): TableScope | undefined =>
    tables
      .filter((table) => table.open < index && index < table.close)
      .sort((a, b) => b.open - a.open)[0];
  const calls: Array<UniqueConstraintCall> = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.kind !== 'ident' || token.value !== 'unique' || !isPunct(tokens[i + 1], '(')) {
      continue;
    }
    const close = pairs.get(i + 1);
    if (close === undefined) {
      continue;
    }
    const nameArg = tokens[i + 2];
    const explicit = nameArg?.kind === 'string' && close > i + 2 ? nameArg.value : undefined;
    const table = tableAt(i);
    const tableName = table?.name ?? '<table>';

    if (isPunct(tokens[i - 1], '.')) {
      const column = table?.columns.find((entry) => entry.start <= i && i < entry.end);
      const key = column?.key ?? '<column>';
      const names =
        explicit !== undefined
          ? [explicit]
          : (column?.names ?? ['<column>']).map((name) => `${tableName}_${name}_unique`);
      calls.push({
        file,
        line: token.line,
        call: collapse(source.slice(tokens[i - 1].start, tokens[close].end)),
        names,
        replacement: (name) => `uniqueIndex('${name}').on(table.${key})`,
      });
      continue;
    }

    // Table level: unique(...).on(columns).
    const onOpen = close + 3;
    if (
      !isPunct(tokens[close + 1], '.') ||
      tokens[close + 2]?.value !== 'on' ||
      !isPunct(tokens[onOpen], '(')
    ) {
      continue;
    }
    const onClose = pairs.get(onOpen);
    if (onClose === undefined) {
      continue;
    }
    const onArgs = collapse(source.slice(tokens[onOpen].end, tokens[onClose].start));
    let names: Array<string>;
    if (explicit !== undefined) {
      names = [explicit];
    } else {
      // Each argument is `t.key`: its last identifier names the column.
      const columnNames = splitArguments(tokens, pairs, onOpen).map(([start, end]) => {
        let key = '<column>';
        for (let index = end - 1; index >= start; index--) {
          if (tokens[index].kind === 'ident') {
            key = tokens[index].value;
            break;
          }
        }
        return table?.columns.find((entry) => entry.key === key)?.names ?? [key];
      });
      // Every column by its first name, then by its last (the snake_case key).
      const first = columnNames.map((options) => options[0]).join('_');
      const last = columnNames.map((options) => options.at(-1)).join('_');
      names = [...new Set([first, last])].map((columns) => `${tableName}_${columns}_unique`);
    }
    calls.push({
      file,
      line: token.line,
      call: collapse(source.slice(token.start, tokens[onClose].end)),
      names,
      replacement: (name) => `uniqueIndex('${name}').on(${onArgs})`,
    });
  }
  return calls;
}

/** The sources whose `import { relations }` the schema scan reports. */
const RELATIONS_SOURCES = new Set(['drizzle-orm', 'void/db']);

/**
 * Lines that import the drizzle-orm 0.x `relations` helper, which drizzle-orm 1.0 removed:
 * `import { relations } from 'drizzle-orm'` (or `'void/db'`), also with `as`.
 */
export function scanRelationsImports(source: string): Array<{ line: number; from: string }> {
  const tokens = tokenize(source);
  const pairs = matchBrackets(tokens);
  const found: Array<{ line: number; from: string }> = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].kind !== 'ident' || tokens[i].value !== 'import') {
      continue;
    }
    // import [type] [Default,] { names } from 'source'
    let open = i + 1;
    while (open < tokens.length && open < i + 5 && !isPunct(tokens[open], '{')) {
      if (tokens[open].kind === 'string' || isPunct(tokens[open], ';')) {
        break;
      }
      open++;
    }
    const close = pairs.get(open);
    if (!isPunct(tokens[open], '{') || close === undefined) {
      continue;
    }
    const from = tokens[close + 2];
    if (tokens[close + 1]?.value !== 'from' || from?.kind !== 'string') {
      continue;
    }
    if (!RELATIONS_SOURCES.has(from.value)) {
      continue;
    }
    const imported = splitArguments(tokens, pairs, open).map(([start, end]) => {
      const parts = tokens.slice(start, end).filter((part) => part.kind === 'ident');
      return parts[0]?.value === 'type' && parts.length > 1 ? parts[1].value : parts[0]?.value;
    });
    if (imported.includes('relations')) {
      found.push({ line: tokens[i].line, from: from.value });
    }
    i = close;
  }
  return found;
}

/** `scanUniqueConstraintCalls` over files on disk. */
export function findUniqueConstraintCalls(files: Array<string>): Array<UniqueConstraintCall> {
  return files.flatMap((file) => scanUniqueConstraintCalls(file, readFileSync(file, 'utf8')));
}

/** `scanRelationsImports` over files on disk, as `<file>:<line>` with the source. */
export function findRelationsImports(files: Array<string>): Array<{ at: string; from: string }> {
  return files.flatMap((file) =>
    scanRelationsImports(readFileSync(file, 'utf8')).map(({ line, from }) => ({
      at: `${file}:${line}`,
      from,
    })),
  );
}
