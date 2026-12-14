// Parser for the Void SQL dialect: tokens to an AST. Hand-written recursive
// descent, no regex.
//
//   query   := SELECT item{,item} FROM requests [WHERE e] [GROUP BY e{,e}] [HAVING e]
//              [ORDER BY e [ASC|DESC]{,…}] [LIMIT int] EOF
//   item    := e [AS alias]
//   e       := or ; or := and{OR and} ; and := not{AND not} ; not := NOT not | cmp
//   cmp     := add [cmpop add | [NOT] LIKE|ILIKE string | [NOT] IN (lit{,lit})
//                   | [NOT] BETWEEN add AND add]
//   add     := mul{(+|-) mul} ; mul := unary{(*|/|%) unary} ; unary := - unary | primary
//   primary := lit | TRUE | FALSE | column | fn(args) | position(a IN b) | ( e )
//
// AND and OR chains become one n-ary node, so a long filter list stays shallow.

import { REPORT_SQL_MAX_TOKENS, ReportSqlError } from './lexer.ts';
import type { ReportToken } from './lexer.ts';

export type ComparisonOp = '=' | '!=' | '<' | '<=' | '>' | '>=';
export type ArithmeticOp = '+' | '-' | '*' | '/' | '%';

export interface NumberLiteral {
  kind: 'number';
  intDigits: string;
  fracDigits: string;
  negative: boolean;
  offset: number;
}

export interface StringLiteral {
  kind: 'string';
  value: string;
  offset: number;
}

export type Literal = NumberLiteral | StringLiteral;

export type ReportExpr =
  | NumberLiteral
  | StringLiteral
  | { kind: 'bool'; value: boolean; offset: number }
  | { kind: 'ident'; name: string; offset: number }
  | { kind: 'compare'; op: ComparisonOp; left: ReportExpr; right: ReportExpr; offset: number }
  | { kind: 'arith'; op: ArithmeticOp; left: ReportExpr; right: ReportExpr; offset: number }
  | { kind: 'logical'; op: 'AND' | 'OR'; items: Array<ReportExpr>; offset: number }
  | { kind: 'not'; operand: ReportExpr; offset: number }
  | { kind: 'neg'; operand: ReportExpr; offset: number }
  | {
      kind: 'like';
      operand: ReportExpr;
      pattern: StringLiteral;
      negated: boolean;
      insensitive: boolean;
      offset: number;
    }
  | { kind: 'in'; operand: ReportExpr; items: Array<Literal>; negated: boolean; offset: number }
  | {
      kind: 'between';
      operand: ReportExpr;
      low: ReportExpr;
      high: ReportExpr;
      negated: boolean;
      offset: number;
    }
  | { kind: 'call'; name: string; args: Array<ReportExpr>; offset: number }
  | { kind: 'interval'; amount: number; unit: string; offset: number };

export interface ReportSelectItem {
  expr: ReportExpr;
  alias: { name: string; offset: number } | null;
}

export interface ReportOrderTerm {
  expr: ReportExpr;
  descending: boolean;
}

export interface ReportQuery {
  select: Array<ReportSelectItem>;
  where: ReportExpr | null;
  groupBy: Array<ReportExpr>;
  having: ReportExpr | null;
  orderBy: Array<ReportOrderTerm>;
  limit: { value: number; offset: number } | null;
}

/** Nesting limit for parentheses, NOT, unary minus and function calls, and for the AST. */
export const REPORT_SQL_MAX_DEPTH = 32;
/** Values in one IN list. */
export const REPORT_SQL_MAX_IN_ITEMS = 100;

const KEYWORDS = new Set([
  'SELECT',
  'FROM',
  'WHERE',
  'GROUP',
  'BY',
  'HAVING',
  'ORDER',
  'ASC',
  'DESC',
  'LIMIT',
  'AS',
  'AND',
  'OR',
  'NOT',
  'LIKE',
  'ILIKE',
  'IN',
  'BETWEEN',
  'TRUE',
  'FALSE',
  'INTERVAL',
]);

// Words a user may reach for. None is part of the dialect; each gets a clear error.
const UNSUPPORTED = new Set([
  'UNION',
  'WITH',
  'JOIN',
  'LEFT',
  'RIGHT',
  'INNER',
  'OUTER',
  'CROSS',
  'FULL',
  'USING',
  'ON',
  'OFFSET',
  'FORMAT',
  'SETTINGS',
  'SHOW',
  'DESCRIBE',
  'EXPLAIN',
  'DISTINCT',
  'INTO',
  'INSERT',
  'CREATE',
  'DROP',
  'ALTER',
  'NULL',
  'IS',
  'CASE',
  'SAMPLE',
  'PREWHERE',
  'ARRAY',
  'FINAL',
  'EXCEPT',
  'INTERSECT',
  'EXISTS',
  'ALL',
  'ANY',
  'QUALIFY',
  'WINDOW',
  'OVER',
]);

export function isReservedWord(name: string): boolean {
  const upper = name.toUpperCase();
  return KEYWORDS.has(upper) || UNSUPPORTED.has(upper);
}

export function parseReportSql(tokens: ReadonlyArray<ReportToken>): ReportQuery {
  return new Parser(tokens).query();
}

class Parser {
  private index = 0;
  private depth = 0;
  private readonly tokens: ReadonlyArray<ReportToken>;

  constructor(tokens: ReadonlyArray<ReportToken>) {
    this.tokens = tokens;
    if (tokens.length - 1 > REPORT_SQL_MAX_TOKENS) {
      throw new ReportSqlError(`The query has more than ${REPORT_SQL_MAX_TOKENS} tokens.`, 0);
    }
  }

  query(): ReportQuery {
    this.expectKeyword('SELECT', 'A report starts with SELECT.');
    if (this.isKeyword('DISTINCT')) {
      this.fail('SELECT DISTINCT is not supported; use GROUP BY.');
    }
    const select: Array<ReportSelectItem> = [];
    do {
      select.push(this.selectItem());
    } while (this.acceptOp(','));

    this.expectKeyword('FROM', 'Expected FROM requests after the selected columns.');
    const table = this.peek();
    if (table.kind !== 'ident' || table.text.toLowerCase() !== 'requests') {
      this.fail('Reports read only FROM requests.', table);
    }
    this.index++;

    let where: ReportExpr | null = null;
    if (this.acceptKeyword('WHERE')) {
      where = this.expression();
    }
    const groupBy: Array<ReportExpr> = [];
    if (this.acceptKeyword('GROUP')) {
      this.expectKeyword('BY', 'Expected BY after GROUP.');
      do {
        groupBy.push(this.expression());
      } while (this.acceptOp(','));
    }
    let having: ReportExpr | null = null;
    if (this.acceptKeyword('HAVING')) {
      having = this.expression();
    }
    const orderBy: Array<ReportOrderTerm> = [];
    if (this.acceptKeyword('ORDER')) {
      this.expectKeyword('BY', 'Expected BY after ORDER.');
      do {
        const expr = this.expression();
        let descending = false;
        if (this.acceptKeyword('DESC')) {
          descending = true;
        } else {
          this.acceptKeyword('ASC');
        }
        orderBy.push({ expr, descending });
      } while (this.acceptOp(','));
    }
    let limit: ReportQuery['limit'] = null;
    if (this.acceptKeyword('LIMIT')) {
      const token = this.peek();
      if (token.kind !== 'number' || token.fracDigits !== '') {
        this.fail('LIMIT takes a whole number.', token);
      }
      this.index++;
      limit = { value: Number(token.intDigits), offset: token.offset };
    }
    const end = this.peek();
    if (end.kind !== 'eof') {
      if (end.kind === 'ident' && end.text.toUpperCase() === 'FROM') {
        this.fail('Reports read only FROM requests, once.', end);
      }
      this.unexpected(end);
    }
    const query: ReportQuery = { select, where, groupBy, having, orderBy, limit };
    checkDepth(query);
    return query;
  }

  private selectItem(): ReportSelectItem {
    const star = this.peek();
    if (star.kind === 'op' && star.text === '*') {
      this.fail('SELECT * is not supported; name the columns.', star);
    }
    const expr = this.expression();
    if (!this.acceptKeyword('AS')) {
      return { expr, alias: null };
    }
    const token = this.peek();
    if (token.kind !== 'ident') {
      this.fail('Expected a name after AS.', token);
    }
    if (isReservedWord(token.text)) {
      this.fail(`${token.text} is a reserved word and cannot be a column name.`, token);
    }
    this.index++;
    return { expr, alias: { name: token.text, offset: token.offset } };
  }

  private expression(): ReportExpr {
    return this.or();
  }

  private or(): ReportExpr {
    const first = this.and();
    const items = [first];
    while (this.acceptKeyword('OR')) {
      items.push(this.and());
    }
    return items.length === 1 ? first : { kind: 'logical', op: 'OR', items, offset: first.offset };
  }

  private and(): ReportExpr {
    const first = this.not();
    const items = [first];
    while (this.acceptKeyword('AND')) {
      items.push(this.not());
    }
    return items.length === 1 ? first : { kind: 'logical', op: 'AND', items, offset: first.offset };
  }

  private not(): ReportExpr {
    const token = this.peek();
    if (this.acceptKeyword('NOT')) {
      return this.nested<ReportExpr>(token, () => ({
        kind: 'not',
        operand: this.not(),
        offset: token.offset,
      }));
    }
    return this.comparison();
  }

  private comparison(): ReportExpr {
    const left = this.additive();
    const token = this.peek();
    if (token.kind === 'op') {
      const op = comparisonOp(token.text);
      if (op) {
        this.index++;
        const right = this.additive();
        const after = this.peek();
        if (after.kind === 'op' && comparisonOp(after.text)) {
          this.fail('Comparisons cannot be chained; join them with AND.', after);
        }
        return { kind: 'compare', op, left, right, offset: token.offset };
      }
      return left;
    }
    let negated = false;
    if (this.isKeyword('NOT')) {
      const next = this.tokens[this.index + 1];
      if (
        next?.kind === 'ident' &&
        ['LIKE', 'ILIKE', 'IN', 'BETWEEN'].includes(next.text.toUpperCase())
      ) {
        this.index++;
        negated = true;
      } else {
        this.unexpected(token);
      }
    }
    if (this.isKeyword('LIKE') || this.isKeyword('ILIKE')) {
      const insensitive = this.isKeyword('ILIKE');
      this.index++;
      const pattern = this.peek();
      if (pattern.kind !== 'string') {
        this.fail('LIKE takes a string pattern.', pattern);
      }
      this.index++;
      return {
        kind: 'like',
        operand: left,
        pattern: { kind: 'string', value: pattern.text, offset: pattern.offset },
        negated,
        insensitive,
        offset: token.offset,
      };
    }
    if (this.acceptKeyword('IN')) {
      this.expectOp('(', 'IN takes a list of values in parentheses.');
      const items: Array<Literal> = [];
      do {
        if (items.length >= REPORT_SQL_MAX_IN_ITEMS) {
          this.fail(`An IN list may hold at most ${REPORT_SQL_MAX_IN_ITEMS} values.`);
        }
        items.push(this.literal('IN lists hold numbers or strings only.'));
      } while (this.acceptOp(','));
      this.expectOp(')', 'Expected ) after the IN list.');
      return { kind: 'in', operand: left, items, negated, offset: token.offset };
    }
    if (this.acceptKeyword('BETWEEN')) {
      const low = this.additive();
      this.expectKeyword('AND', 'BETWEEN takes two values joined by AND.');
      const high = this.additive();
      return { kind: 'between', operand: left, low, high, negated, offset: token.offset };
    }
    return left;
  }

  private additive(): ReportExpr {
    let left = this.multiplicative();
    for (;;) {
      const token = this.peek();
      if (token.kind === 'op' && (token.text === '+' || token.text === '-')) {
        this.index++;
        const right = this.multiplicative();
        left = { kind: 'arith', op: token.text, left, right, offset: token.offset };
        continue;
      }
      return left;
    }
  }

  private multiplicative(): ReportExpr {
    let left = this.unary();
    for (;;) {
      const token = this.peek();
      if (token.kind === 'op' && (token.text === '*' || token.text === '/' || token.text === '%')) {
        this.index++;
        const right = this.unary();
        left = { kind: 'arith', op: token.text, left, right, offset: token.offset };
        continue;
      }
      return left;
    }
  }

  private unary(): ReportExpr {
    const token = this.peek();
    if (token.kind === 'op' && token.text === '-') {
      this.index++;
      const next = this.peek();
      if (next.kind === 'number') {
        this.index++;
        return numberLiteral(next, true, token.offset);
      }
      return this.nested<ReportExpr>(token, () => ({
        kind: 'neg',
        operand: this.unary(),
        offset: token.offset,
      }));
    }
    if (token.kind === 'op' && token.text === '+') {
      this.fail('Unary + is not supported.', token);
    }
    return this.primary();
  }

  private primary(): ReportExpr {
    const token = this.peek();
    switch (token.kind) {
      case 'number':
        this.index++;
        return numberLiteral(token, false, token.offset);
      case 'string':
        this.index++;
        return { kind: 'string', value: token.text, offset: token.offset };
      case 'op':
        if (token.text === '(') {
          this.index++;
          return this.nested(token, () => {
            if (this.isKeyword('SELECT')) {
              this.fail('Subqueries are not supported.');
            }
            const inner = this.expression();
            this.expectOp(')', 'Expected ).');
            return inner;
          });
        }
        return this.unexpected(token);
      case 'ident':
        return this.identifier(token);
      default:
        return this.fail('The query ends too early.', token);
    }
  }

  private identifier(token: ReportToken): ReportExpr {
    const upper = token.text.toUpperCase();
    if (upper === 'TRUE' || upper === 'FALSE') {
      this.index++;
      return { kind: 'bool', value: upper === 'TRUE', offset: token.offset };
    }
    if (UNSUPPORTED.has(upper)) {
      this.fail(`${upper} is not supported.`, token);
    }
    if (KEYWORDS.has(upper)) {
      if (upper === 'SELECT') {
        this.fail('Subqueries are not supported.', token);
      }
      this.unexpected(token);
    }
    this.index++;
    const open = this.peek();
    if (!(open.kind === 'op' && open.text === '(')) {
      return { kind: 'ident', name: token.text, offset: token.offset };
    }
    this.index++;
    return this.nested(token, () => this.callArguments(token));
  }

  private callArguments(name: ReportToken): ReportExpr {
    const lower = name.text.toLowerCase();
    const args: Array<ReportExpr> = [];
    const close = () => {
      this.expectOp(')', `Expected ) after the arguments of ${name.text}.`);
      return { kind: 'call' as const, name: name.text, args, offset: name.offset };
    };
    if (this.acceptOp(')')) {
      return { kind: 'call', name: name.text, args, offset: name.offset };
    }
    if (lower === 'count') {
      const star = this.peek();
      if (star.kind === 'op' && star.text === '*') {
        this.index++;
        return close();
      }
      if (this.isKeyword('DISTINCT')) {
        this.fail('count(DISTINCT …) is not supported: AE results are sampled.');
      }
    }
    if (lower === 'position') {
      const needle = this.additive();
      if (this.acceptKeyword('IN')) {
        const haystack = this.additive();
        args.push(haystack, needle);
        return close();
      }
      args.push(needle);
      while (this.acceptOp(',')) {
        args.push(this.expression());
      }
      return close();
    }
    if (lower === 'tostartofinterval') {
      args.push(this.expression());
      this.expectOp(',', 'toStartOfInterval takes (time, INTERVAL n MINUTE|HOUR|DAY).');
      args.push(this.interval());
      return close();
    }
    do {
      args.push(this.expression());
    } while (this.acceptOp(','));
    return close();
  }

  private interval(): ReportExpr {
    const start = this.peek();
    this.expectKeyword('INTERVAL', 'toStartOfInterval takes (time, INTERVAL n MINUTE|HOUR|DAY).');
    const amount = this.peek();
    let digits: string | null = null;
    if (amount.kind === 'number' && amount.fracDigits === '') {
      digits = amount.intDigits ?? null;
    } else if (amount.kind === 'string' && amount.text.length > 0 && amount.text.length <= 4) {
      digits = amount.text;
      for (const char of amount.text) {
        if (char < '0' || char > '9') {
          digits = null;
        }
      }
    }
    if (digits === null) {
      this.fail('INTERVAL takes a whole number, such as INTERVAL 5 MINUTE.', amount);
    }
    this.index++;
    const unit = this.peek();
    if (unit.kind !== 'ident') {
      this.fail('INTERVAL takes a unit: MINUTE, HOUR or DAY.', unit);
    }
    this.index++;
    return { kind: 'interval', amount: Number(digits), unit: unit.text, offset: start.offset };
  }

  private literal(message: string): Literal {
    const token = this.peek();
    if (token.kind === 'string') {
      this.index++;
      return { kind: 'string', value: token.text, offset: token.offset };
    }
    if (token.kind === 'number') {
      this.index++;
      return numberLiteral(token, false, token.offset);
    }
    if (token.kind === 'op' && token.text === '-') {
      const next = this.tokens[this.index + 1];
      if (next?.kind === 'number') {
        this.index += 2;
        return numberLiteral(next, true, token.offset);
      }
    }
    return this.fail(message, token);
  }

  private nested<T>(token: ReportToken, parse: () => T): T {
    this.depth++;
    if (this.depth > REPORT_SQL_MAX_DEPTH) {
      this.fail(`The query nests more than ${REPORT_SQL_MAX_DEPTH} levels deep.`, token);
    }
    const result = parse();
    this.depth--;
    return result;
  }

  private peek(): ReportToken {
    return this.tokens[Math.min(this.index, this.tokens.length - 1)];
  }

  private isKeyword(word: string): boolean {
    const token = this.peek();
    return token.kind === 'ident' && token.text.toUpperCase() === word;
  }

  private acceptKeyword(word: string): boolean {
    if (this.isKeyword(word)) {
      this.index++;
      return true;
    }
    return false;
  }

  private expectKeyword(word: string, message: string): void {
    if (!this.acceptKeyword(word)) {
      this.fail(message);
    }
  }

  private acceptOp(text: string): boolean {
    const token = this.peek();
    if (token.kind === 'op' && token.text === text) {
      this.index++;
      return true;
    }
    return false;
  }

  private expectOp(text: string, message: string): void {
    if (!this.acceptOp(text)) {
      this.fail(message);
    }
  }

  private unexpected(token: ReportToken): never {
    if (token.kind === 'eof') {
      this.fail('The query ends too early.', token);
    }
    if (token.kind === 'ident' && UNSUPPORTED.has(token.text.toUpperCase())) {
      this.fail(`${token.text.toUpperCase()} is not supported.`, token);
    }
    const shown = token.kind === 'string' ? 'a string' : `"${token.text}"`;
    this.fail(`Unexpected ${shown}.`, token);
  }

  private fail(message: string, token: ReportToken = this.peek()): never {
    throw new ReportSqlError(message, token.offset);
  }
}

function comparisonOp(text: string): ComparisonOp | null {
  switch (text) {
    case '=':
    case '!=':
    case '<':
    case '<=':
    case '>':
    case '>=':
      return text;
    case '<>':
      return '!=';
    default:
      return null;
  }
}

function numberLiteral(token: ReportToken, negative: boolean, offset: number): NumberLiteral {
  return {
    kind: 'number',
    intDigits: token.intDigits ?? '0',
    fracDigits: token.fracDigits ?? '',
    negative,
    offset,
  };
}

function exprChildren(expr: ReportExpr): Array<ReportExpr> {
  switch (expr.kind) {
    case 'compare':
    case 'arith':
      return [expr.left, expr.right];
    case 'logical':
      return expr.items;
    case 'not':
    case 'neg':
      return [expr.operand];
    case 'like':
      return [expr.operand];
    case 'in':
      return [expr.operand];
    case 'between':
      return [expr.operand, expr.low, expr.high];
    case 'call':
      return expr.args;
    default:
      return [];
  }
}

// Long + or * chains are left-deep; this bounds the AST the emitter walks and
// the parentheses AE has to read.
function exprDepth(expr: ReportExpr): number {
  let deepest = 0;
  for (const child of exprChildren(expr)) {
    deepest = Math.max(deepest, exprDepth(child));
  }
  return deepest + 1;
}

function checkDepth(query: ReportQuery): void {
  const all: Array<ReportExpr> = [
    ...query.select.map((item) => item.expr),
    ...query.groupBy,
    ...query.orderBy.map((term) => term.expr),
  ];
  if (query.where) {
    all.push(query.where);
  }
  if (query.having) {
    all.push(query.having);
  }
  for (const expr of all) {
    if (exprDepth(expr) > REPORT_SQL_MAX_DEPTH) {
      throw new ReportSqlError(
        `The query nests more than ${REPORT_SQL_MAX_DEPTH} levels deep.`,
        expr.offset,
      );
    }
  }
}

export { exprChildren };
