// Emitter for the Void SQL dialect: checked IR to AE SQL tokens. It never
// copies user text: identifiers come from fixed tables, numbers are written
// from their parsed value, and strings go through one literal emitter that
// refuses anything needing an escape.
//
// Invariants (asserted by `assertEmittedSql` before any SQL leaves the module):
// - one space between every token, so `-` `-` or `/` `*` can never touch;
// - every unary and binary node is wrapped in its own parentheses;
// - a negative literal is written `( -N )`;
// - no `--`, `/*`, `*/`, `;`, backslash, double quote, backtick or
//   non-printable character anywhere in the output.

export type ReportIr =
  | { k: 'raw'; tokens: ReadonlyArray<string> }
  | { k: 'num'; value: number; fraction: number; negative: boolean }
  | { k: 'str'; value: string }
  | { k: 'time'; value: string }
  | { k: 'bin'; op: string; left: ReportIr; right: ReportIr }
  | { k: 'nary'; op: 'AND' | 'OR'; items: ReadonlyArray<ReportIr> }
  | { k: 'not'; operand: ReportIr }
  | { k: 'neg'; operand: ReportIr }
  | { k: 'like'; operand: ReportIr; pattern: string; negated: boolean; insensitive: boolean }
  | { k: 'in'; operand: ReportIr; items: ReadonlyArray<ReportIr>; negated: boolean }
  | { k: 'between'; operand: ReportIr; low: ReportIr; high: ReportIr; negated: boolean }
  | { k: 'call'; name: string; args: ReadonlyArray<ReportIr> }
  | { k: 'param'; name: string; params: ReadonlyArray<ReportIr>; args: ReadonlyArray<ReportIr> }
  | { k: 'interval'; amount: number; unit: string }
  /** An aggregate, already rewritten for sampling. Emitted as its inner node. */
  | { k: 'agg'; inner: ReportIr };

export class ReportSqlEmitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReportSqlEmitError';
  }
}

/** The only way a string reaches AE SQL. */
export function stringLiteralToken(value: string): string {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 32 || code > 126 || value[index] === "'" || value[index] === '\\') {
      throw new ReportSqlEmitError('A string literal needs escaping and cannot be emitted.');
    }
  }
  return `'${value}'`;
}

function numberToken(value: number, fraction: number): string {
  if (!Number.isFinite(value) || value < 0 || fraction < 0 || fraction > 15) {
    throw new ReportSqlEmitError('A number cannot be emitted.');
  }
  return value.toFixed(fraction);
}

function list(items: ReadonlyArray<ReportIr>, out: Array<string>): void {
  items.forEach((item, index) => {
    if (index > 0) {
      out.push(',');
    }
    emitIr(item, out);
  });
}

export function emitIr(ir: ReportIr, out: Array<string>): void {
  switch (ir.k) {
    case 'raw':
      out.push(...ir.tokens);
      return;
    case 'num':
      if (ir.negative) {
        out.push('(', `-${numberToken(ir.value, ir.fraction)}`, ')');
      } else {
        out.push(numberToken(ir.value, ir.fraction));
      }
      return;
    case 'str':
      out.push(stringLiteralToken(ir.value));
      return;
    case 'time':
      out.push('toDateTime', '(', stringLiteralToken(ir.value), ')');
      return;
    case 'bin':
      out.push('(');
      emitIr(ir.left, out);
      out.push(ir.op);
      emitIr(ir.right, out);
      out.push(')');
      return;
    case 'nary':
      out.push('(');
      ir.items.forEach((item, index) => {
        if (index > 0) {
          out.push(ir.op);
        }
        emitIr(item, out);
      });
      out.push(')');
      return;
    case 'not':
      out.push('(', 'NOT');
      emitIr(ir.operand, out);
      out.push(')');
      return;
    case 'neg':
      out.push('(', '-');
      emitIr(ir.operand, out);
      out.push(')');
      return;
    case 'like':
      out.push('(');
      emitIr(ir.operand, out);
      if (ir.negated) {
        out.push('NOT');
      }
      out.push(ir.insensitive ? 'ILIKE' : 'LIKE', stringLiteralToken(ir.pattern), ')');
      return;
    case 'in':
      out.push('(');
      emitIr(ir.operand, out);
      if (ir.negated) {
        out.push('NOT');
      }
      out.push('IN', '(');
      list(ir.items, out);
      out.push(')', ')');
      return;
    case 'between':
      out.push('(');
      emitIr(ir.operand, out);
      if (ir.negated) {
        out.push('NOT');
      }
      out.push('BETWEEN');
      emitIr(ir.low, out);
      out.push('AND');
      emitIr(ir.high, out);
      out.push(')');
      return;
    case 'call':
      out.push(ir.name, '(');
      list(ir.args, out);
      out.push(')');
      return;
    case 'param':
      out.push(ir.name, '(');
      list(ir.params, out);
      out.push(')', '(');
      list(ir.args, out);
      out.push(')');
      return;
    case 'interval':
      out.push('INTERVAL', stringLiteralToken(String(ir.amount)), ir.unit);
      return;
    case 'agg':
      emitIr(ir.inner, out);
      return;
  }
}

export function irTokens(ir: ReportIr): Array<string> {
  const out: Array<string> = [];
  emitIr(ir, out);
  return out;
}

/** The canonical text of an expression, used to match GROUP BY and ORDER BY terms. */
export function irKey(ir: ReportIr): string {
  return irTokens(ir).join(' ');
}

const BANNED_SEQUENCES = ['--', '/*', '*/', ';', '\\', '"', '`'];

function isStringToken(token: string): boolean {
  return token.startsWith("'");
}

/**
 * Parentheses outside string literals balance, and never close more than
 * they opened. With `oneGroup`, depth returns to zero only at the last token,
 * so the tokens are a single parenthesised group.
 */
export function assertBalanced(tokens: ReadonlyArray<string>, oneGroup: boolean): void {
  let depth = 0;
  tokens.forEach((token, index) => {
    if (isStringToken(token)) {
      return;
    }
    for (const char of token) {
      if (char === '(') {
        depth++;
      } else if (char === ')') {
        depth--;
        if (depth < 0) {
          throw new ReportSqlEmitError('Emitted parentheses do not balance.');
        }
        if (oneGroup && depth === 0 && index !== tokens.length - 1) {
          throw new ReportSqlEmitError('The user filter is not one parenthesised group.');
        }
      }
    }
  });
  if (depth !== 0) {
    throw new ReportSqlEmitError('Emitted parentheses do not balance.');
  }
}

/** The last check before SQL leaves the compiler. */
export function assertEmittedSql(tokens: ReadonlyArray<string>, sql: string): void {
  for (const token of tokens) {
    if (token.length === 0) {
      throw new ReportSqlEmitError('An empty token was emitted.');
    }
    if (isStringToken(token)) {
      if (token.length < 2 || !token.endsWith("'") || token.slice(1, -1).includes("'")) {
        throw new ReportSqlEmitError('A string literal was emitted badly.');
      }
    } else if (token.includes(' ') || token.includes("'")) {
      throw new ReportSqlEmitError('A token holds a space or quote.');
    }
  }
  for (let index = 0; index < sql.length; index++) {
    const code = sql.charCodeAt(index);
    if (code < 32 || code > 126) {
      throw new ReportSqlEmitError('The emitted SQL holds a non-printable character.');
    }
  }
  for (const banned of BANNED_SEQUENCES) {
    if (sql.includes(banned)) {
      throw new ReportSqlEmitError(`The emitted SQL holds "${banned}".`);
    }
  }
  assertBalanced(tokens, false);
  let quotes = 0;
  for (const char of sql) {
    if (char === "'") {
      quotes++;
    }
  }
  if (quotes % 2 !== 0) {
    throw new ReportSqlEmitError('The emitted SQL holds an odd number of quotes.');
  }
  const count = (word: string) => tokens.filter((token) => token === word).length;
  if (count('SELECT') !== 1 || count('FROM') !== 1 || count('WHERE') !== 1) {
    throw new ReportSqlEmitError('The emitted SQL must hold one SELECT, FROM and WHERE.');
  }
  if (count('FORMAT') !== 1 || tokens.at(-2) !== 'FORMAT' || tokens.at(-1) !== 'JSON') {
    throw new ReportSqlEmitError('The emitted SQL must end with FORMAT JSON.');
  }
}
