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

import { ReportSqlError, isDigits } from './lexer.ts';
import type { ReportToken } from './lexer.ts';

type ComparisonOp = '=' | '!=' | '<' | '<=' | '>' | '>=';
type ArithmeticOp = '+' | '-' | '*' | '/' | '%';

interface NumberLiteral {
  kind: 'number';
  intDigits: string;
  fracDigits: string;
  negative: boolean;
  offset: number;
}

interface StringLiteral {
  kind: 'string';
  value: string;
  offset: number;
}

type Literal = NumberLiteral | StringLiteral;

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

interface ReportSelectItem {
  expr: ReportExpr;
  alias: { name: string; offset: number } | null;
}

interface ReportGroupTerm {
  expr: ReportExpr;
  /** The term as written, tokens joined by single spaces, for error messages. */
  text: string;
}

interface ReportOrderTerm {
  expr: ReportExpr;
  descending: boolean;
}

export interface ReportQuery {
  select: Array<ReportSelectItem>;
  where: ReportExpr | null;
  groupBy: Array<ReportGroupTerm>;
  having: ReportExpr | null;
  orderBy: Array<ReportOrderTerm>;
  limit: { value: number; offset: number } | null;
}

/** Nesting limit for parentheses, NOT, unary minus and function calls, and for the AST. */
const REPORT_SQL_MAX_DEPTH = 32;
/** Values in one IN list. */
const REPORT_SQL_MAX_IN_ITEMS = 100;

const KEYWORDS = new Set(
  (
    'SELECT FROM WHERE GROUP BY HAVING ORDER ASC DESC LIMIT AS ' +
    'AND OR NOT LIKE ILIKE IN BETWEEN TRUE FALSE INTERVAL'
  ).split(' '),
);

// Words a user may reach for. None is part of the dialect; each gets a clear error.
const UNSUPPORTED = new Set(
  (
    'UNION WITH JOIN LEFT RIGHT INNER OUTER CROSS FULL USING ON OFFSET FORMAT SETTINGS SHOW ' +
    'DESCRIBE EXPLAIN DISTINCT INTO INSERT CREATE DROP ALTER NULL IS CASE SAMPLE PREWHERE ARRAY ' +
    'FINAL EXCEPT INTERSECT EXISTS ALL ANY QUALIFY WINDOW OVER'
  ).split(' '),
);

const COMPARISON_OPS = new Map<string, ComparisonOp>([
  ['=', '='],
  ['!=', '!='],
  ['<>', '!='],
  ['<', '<'],
  ['<=', '<='],
  ['>', '>'],
  ['>=', '>='],
]);

export function parseReportSql(tokens: ReadonlyArray<ReportToken>): ReportQuery {
  return new Parser(tokens).query();
}

class Parser {
  private index = 0;
  private depth = 0;
  private readonly tokens: ReadonlyArray<ReportToken>;

  constructor(tokens: ReadonlyArray<ReportToken>) {
    this.tokens = tokens;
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

    const where = this.acceptKeyword('WHERE') ? this.expression() : null;
    const groupBy: Array<ReportGroupTerm> = [];
    if (this.acceptKeyword('GROUP')) {
      this.expectKeyword('BY', 'Expected BY after GROUP.');
      do {
        const start = this.index;
        const expr = this.expression();
        groupBy.push({ expr, text: this.writtenText(start) });
      } while (this.acceptOp(','));
    }
    const having = this.acceptKeyword('HAVING') ? this.expression() : null;
    const orderBy: Array<ReportOrderTerm> = [];
    if (this.acceptKeyword('ORDER')) {
      this.expectKeyword('BY', 'Expected BY after ORDER.');
      do {
        const expr = this.expression();
        const descending = this.acceptKeyword('DESC');
        if (!descending) {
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
    if (this.isOp('*')) {
      this.fail('SELECT * is not supported; name the columns.');
    }
    const expr = this.expression();
    if (!this.acceptKeyword('AS')) {
      return { expr, alias: null };
    }
    const token = this.peek();
    if (token.kind !== 'ident') {
      this.fail('Expected a name after AS.', token);
    }
    const upper = token.text.toUpperCase();
    if (KEYWORDS.has(upper) || UNSUPPORTED.has(upper)) {
      this.fail(`${token.text} is a reserved word and cannot be a column name.`, token);
    }
    this.index++;
    return { expr, alias: { name: token.text, offset: token.offset } };
  }

  private expression(): ReportExpr {
    return this.logical('OR', () => this.logical('AND', () => this.not()));
  }

  private logical(op: 'AND' | 'OR', next: () => ReportExpr): ReportExpr {
    const first = next();
    const items = [first];
    while (this.acceptKeyword(op)) {
      items.push(next());
    }
    return items.length === 1 ? first : { kind: 'logical', op, items, offset: first.offset };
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
      const op = COMPARISON_OPS.get(token.text);
      if (op) {
        this.index++;
        const right = this.additive();
        const after = this.peek();
        if (after.kind === 'op' && COMPARISON_OPS.has(after.text)) {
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
    return this.binary('+-', () => this.binary('*/%', () => this.unary()));
  }

  private binary(ops: string, next: () => ReportExpr): ReportExpr {
    let left = next();
    for (;;) {
      const token = this.peek();
      if (token.kind !== 'op' || token.text.length !== 1 || !ops.includes(token.text)) {
        return left;
      }
      this.index++;
      const right = next();
      left = { kind: 'arith', op: token.text as ArithmeticOp, left, right, offset: token.offset };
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
    if (this.isOp('+')) {
      this.fail('Unary + is not supported.');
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
    if (!this.acceptOp('(')) {
      return { kind: 'ident', name: token.text, offset: token.offset };
    }
    const call = this.nested(token, () => this.callArguments(token));
    if (this.isOp('(')) {
      // AE writes parametric functions as quantile(0.95)(x); reports take one pair.
      this.fail(
        token.text.toLowerCase() === 'quantile'
          ? 'Write quantile(level, value), for example quantile(0.95, duration_ms).'
          : `${token.text}(...) cannot be followed by another (.`,
      );
    }
    return call;
  }

  private callArguments(name: ReportToken): ReportExpr {
    const lower = name.text.toLowerCase();
    const args: Array<ReportExpr> = [];
    const close = () => {
      this.expectOp(')', `Expected ) after the arguments of ${name.text}.`);
      return { kind: 'call' as const, name: name.text, args, offset: name.offset };
    };
    if (this.isOp(')')) {
      return close();
    }
    if (lower === 'count') {
      if (this.acceptOp('*')) {
        return close();
      }
      if (this.isKeyword('DISTINCT')) {
        this.fail('count(DISTINCT …) is not supported: AE results are sampled.');
      }
    }
    if (lower === 'position') {
      const needle = this.additive();
      if (this.acceptKeyword('IN')) {
        args.push(this.additive(), needle);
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
      digits = isDigits(amount.text) ? amount.text : null;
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

  // A string, a number or a negative number: unary() parses exactly these.
  private literal(message: string): Literal {
    const token = this.peek();
    const negative = this.isOp('-') && this.tokens[this.index + 1]?.kind === 'number';
    if (token.kind !== 'string' && token.kind !== 'number' && !negative) {
      this.fail(message, token);
    }
    return this.unary() as Literal;
  }

  // Tokens from `start` to here, as the user wrote them: single spaces, none
  // inside parentheses, before a comma or between a function and its `(`.
  private writtenText(start: number): string {
    let text = '';
    for (let at = start; at < this.index; at++) {
      const token = this.tokens[at];
      const previous = this.tokens[at - 1];
      const tight =
        at === start ||
        isOpToken(previous, '(') ||
        isOpToken(token, ')') ||
        isOpToken(token, ',') ||
        (isOpToken(token, '(') &&
          previous.kind === 'ident' &&
          !KEYWORDS.has(previous.text.toUpperCase()));
      text += `${tight ? '' : ' '}${token.kind === 'string' ? `'${token.text}'` : token.text}`;
    }
    return text.length > 80 ? `${text.slice(0, 79)}…` : text;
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

  private isOp(text: string): boolean {
    const token = this.peek();
    return token.kind === 'op' && token.text === text;
  }

  private isKeyword(word: string): boolean {
    const token = this.peek();
    return token.kind === 'ident' && token.text.toUpperCase() === word;
  }

  private acceptKeyword(word: string): boolean {
    const found = this.isKeyword(word);
    this.index += Number(found);
    return found;
  }

  private expectKeyword(word: string, message: string): void {
    if (!this.acceptKeyword(word)) {
      this.fail(message);
    }
  }

  private acceptOp(text: string): boolean {
    const found = this.isOp(text);
    this.index += Number(found);
    return found;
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

function isOpToken(token: ReportToken, op: string): boolean {
  return token.kind === 'op' && token.text === op;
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
    case 'like':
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
  return 1 + Math.max(0, ...exprChildren(expr).map(exprDepth));
}

function checkDepth(query: ReportQuery): void {
  const all = [
    ...query.select.map((item) => item.expr),
    ...query.groupBy.map((term) => term.expr),
    ...query.orderBy.map((term) => term.expr),
    query.where,
    query.having,
  ];
  const deep = all.find((expr) => expr && exprDepth(expr) > REPORT_SQL_MAX_DEPTH);
  if (deep) {
    throw new ReportSqlError(
      `The query nests more than ${REPORT_SQL_MAX_DEPTH} levels deep.`,
      deep.offset,
    );
  }
}
