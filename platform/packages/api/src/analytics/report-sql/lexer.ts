// Lexer for the Void SQL dialect. Hand-written and char by char: no regex.
//
// Tokens: identifiers, numbers (digits[.digits], at most 15 digits, no
// exponent or hex), strings ('...'), the operators below, and EOF. `--` and
// `/* */` comments are dropped. Everything else is an error, including the
// characters AE SQL could read as structure (; " ` [ ] { } ? : $ @ # | & ^ ~ \).
//
// String rule (v1, until Phase 0 check 7 records how AE escapes): a literal
// holds printable ASCII only, with no quote, no backslash, and none of the
// sequences `--`, `/*`, `*/` or `;`. So a literal never needs escaping, and the
// emitted SQL can be asserted free of comment and statement tokens as a whole.

export class ReportSqlError extends Error {
  readonly offset: number;

  constructor(message: string, offset: number) {
    super(message);
    this.name = 'ReportSqlError';
    this.offset = offset;
  }
}

export interface ReportToken {
  kind: 'ident' | 'number' | 'string' | 'op' | 'eof';
  /** Identifier as written, operator text, or string contents. */
  text: string;
  offset: number;
  /** Number tokens: the integer and fraction digits as parsed. */
  intDigits?: string;
  fracDigits?: string;
}

/** Source limit in UTF-8 bytes. */
export const REPORT_SQL_MAX_BYTES = 8 * 1024;
/** Token limit, EOF excluded. */
const REPORT_SQL_MAX_TOKENS = 1000;
const MAX_NUMBER_DIGITS = 15;
const MAX_IDENT_LENGTH = 64;
const MAX_STRING_LENGTH = 1024;

const TWO_CHAR_OPS = new Set(['!=', '<>', '<=', '>=']);
const ONE_CHAR_OPS = '=<>+-*/%(),';

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

export function isDigits(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    if (!isDigit(text.charCodeAt(index))) {
      return false;
    }
  }
  return true;
}

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || isDigit(code);
}

function isSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isControl(code: number): boolean {
  return code < 32 || code === 127 || (code >= 128 && code < 160);
}

function describeChar(char: string): string {
  const code = char.codePointAt(0) ?? 0;
  if (isControl(code)) {
    return `control character U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
  }
  return `character ${JSON.stringify(char)}`;
}

export function lexReportSql(source: string): Array<ReportToken> {
  if (new TextEncoder().encode(source).length > REPORT_SQL_MAX_BYTES) {
    throw new ReportSqlError(`The query is longer than ${REPORT_SQL_MAX_BYTES} bytes.`, 0);
  }
  const tokens: Array<ReportToken> = [];
  let index = 0;
  const push = (token: ReportToken) => {
    tokens.push(token);
    if (tokens.length > REPORT_SQL_MAX_TOKENS) {
      throw new ReportSqlError(
        `The query has more than ${REPORT_SQL_MAX_TOKENS} tokens.`,
        token.offset,
      );
    }
  };

  while (index < source.length) {
    const code = source.charCodeAt(index);
    const char = source[index];
    const next = source[index + 1];

    if (isSpace(code)) {
      index++;
      continue;
    }
    if (char === '-' && next === '-') {
      // Line comment: dropped up to the end of the line (\n, \r or \r\n).
      while (index < source.length && source[index] !== '\n' && source[index] !== '\r') {
        assertCommentChar(source, index);
        index++;
      }
      continue;
    }
    if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      for (let at = index + 2; at < (end === -1 ? source.length : end); at++) {
        assertCommentChar(source, at);
      }
      if (end === -1) {
        throw new ReportSqlError('The comment is not closed with */.', index);
      }
      index = end + 2;
      continue;
    }
    if (isIdentStart(code)) {
      const start = index;
      while (index < source.length && isIdentPart(source.charCodeAt(index))) {
        index++;
      }
      if (index - start > MAX_IDENT_LENGTH) {
        throw new ReportSqlError(
          `Names may be at most ${MAX_IDENT_LENGTH} characters long.`,
          start,
        );
      }
      push({ kind: 'ident', text: source.slice(start, index), offset: start });
      continue;
    }
    if (isDigit(code)) {
      const token = lexNumber(source, index);
      push(token);
      index += token.text.length;
      continue;
    }
    if (char === "'") {
      const token = lexString(source, index);
      push(token);
      index += token.text.length + 2;
      continue;
    }
    const pair = source.slice(index, index + 2);
    if (TWO_CHAR_OPS.has(pair)) {
      push({ kind: 'op', text: pair, offset: index });
      index += 2;
      continue;
    }
    if (ONE_CHAR_OPS.includes(char)) {
      push({ kind: 'op', text: char, offset: index });
      index++;
      continue;
    }
    if (char === ';') {
      throw new ReportSqlError('Only one statement is allowed; remove ";".', index);
    }
    if (char === '"' || char === '`' || char === '[') {
      throw new ReportSqlError('Quoted names are not supported; use a column name.', index);
    }
    const whole = String.fromCodePoint(source.codePointAt(index) ?? code);
    throw new ReportSqlError(`Unexpected ${describeChar(whole)}.`, index);
  }
  tokens.push({ kind: 'eof', text: '', offset: source.length });
  return tokens;
}

// Comments may hold any printable text, but not control characters: a stray
// control byte in a comment is as suspicious as one anywhere else.
function assertCommentChar(source: string, index: number): void {
  const code = source.charCodeAt(index);
  if (!isSpace(code) && isControl(code)) {
    throw new ReportSqlError(`Unexpected ${describeChar(source[index])}.`, index);
  }
}

function lexNumber(source: string, start: number): ReportToken {
  let index = start;
  while (index < source.length && isDigit(source.charCodeAt(index))) {
    index++;
  }
  const intDigits = source.slice(start, index);
  let fracDigits = '';
  if (source[index] === '.') {
    const fracStart = index + 1;
    index = fracStart;
    while (index < source.length && isDigit(source.charCodeAt(index))) {
      index++;
    }
    fracDigits = source.slice(fracStart, index);
    if (fracDigits.length === 0) {
      throw new ReportSqlError('A number needs digits after the decimal point.', start);
    }
  }
  if (index < source.length && (isIdentPart(source.charCodeAt(index)) || source[index] === '.')) {
    throw new ReportSqlError(
      'Numbers are written as digits with an optional decimal part (no exponent or hex).',
      start,
    );
  }
  if (intDigits.length + fracDigits.length > MAX_NUMBER_DIGITS) {
    throw new ReportSqlError(`Numbers may have at most ${MAX_NUMBER_DIGITS} digits.`, start);
  }
  return { kind: 'number', text: source.slice(start, index), offset: start, intDigits, fracDigits };
}

function lexString(source: string, start: number): ReportToken {
  let index = start + 1;
  while (index < source.length) {
    const char = source[index];
    const code = source.charCodeAt(index);
    if (char === "'") {
      break;
    }
    if (char === '\\') {
      throw new ReportSqlError('Strings may not contain a backslash.', index);
    }
    if (code < 32 || code > 126) {
      throw new ReportSqlError(
        code < 32 || code === 127
          ? `Strings may not contain a ${describeChar(char)}.`
          : 'Strings may hold printable ASCII only (percent-encode other characters).',
        index,
      );
    }
    index++;
  }
  if (index >= source.length) {
    throw new ReportSqlError('The string is not closed with a quote.', start);
  }
  if (source[index + 1] === "'") {
    throw new ReportSqlError('Strings may not contain a quote.', index);
  }
  const text = source.slice(start + 1, index);
  if (text.length > MAX_STRING_LENGTH) {
    throw new ReportSqlError(`Strings may be at most ${MAX_STRING_LENGTH} characters long.`, start);
  }
  for (const banned of ['--', '/*', '*/', ';']) {
    const at = text.indexOf(banned);
    if (at !== -1) {
      throw new ReportSqlError(`Strings may not contain "${banned}".`, start + 1 + at);
    }
  }
  return { kind: 'string', text, offset: start };
}
