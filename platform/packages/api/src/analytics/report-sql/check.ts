// Checker for the Void SQL dialect: AST to typed IR. It resolves friendly
// columns to fixed AE expressions, checks types and the function allow-list,
// rewrites aggregates for AE sampling, tracks sensitive columns, applies the
// minimal-mode block, and enforces the GROUP BY / ORDER BY / LIMIT rules.

import {
  INTERVAL_UNITS,
  canonicalFunction,
  codedLabels,
  isRawSlotName,
  reportColumn,
} from './columns.ts';
import type { ReportValueType } from './columns.ts';
import { irKey } from './emit.ts';
import type { ReportIr } from './emit.ts';
import { ReportSqlError } from './lexer.ts';
import type { ReportExpr, ReportQuery } from './parser.ts';

/** Hard cap on result rows; a revision's LIMIT may not exceed it. */
export const REPORT_SQL_MAX_LIMIT = 10_000;
/** Rows when the query has no LIMIT. */
export const REPORT_SQL_DEFAULT_LIMIT = 100;
const MAX_SELECT_ITEMS = 50;
const MAX_GROUP_KEYS = 20;
const MAX_ORDER_TERMS = 10;
const MAX_INTERVAL_AMOUNT = 1000;

export interface CheckedColumn {
  /** Output name: the alias, or the column name for a bare column. */
  name: string;
  /** Generated alias in the emitted SQL. */
  alias: string;
  type: ReportValueType;
}

export interface CheckedQuery {
  select: Array<{ ir: ReportIr; column: CheckedColumn }>;
  where: ReportIr | null;
  groupBy: Array<ReportIr>;
  having: ReportIr | null;
  orderBy: Array<{ alias: string; descending: boolean }>;
  limit: number;
  sensitiveColumns: Array<string>;
  includesPreview: boolean;
  /** Grouped or aggregated: every number is sample weighted, so an estimate. */
  aggregated: boolean;
}

export interface CheckOptions {
  minimal: boolean;
  maxRows: number;
}

interface Typed {
  ir: ReportIr;
  type: ReportValueType;
  aggregate: boolean;
  /** A bare `content` or `cache` column. */
  coded: boolean;
  /** Set for string and number literals. */
  literal: 'string' | 'number' | null;
  /** The string value of a string literal. */
  text: string;
}

type Scope = 'select' | 'where' | 'group' | 'having' | 'order';

interface Context {
  scope: Scope;
  inAggregate: boolean;
}

const SAMPLE_INTERVAL: ReportIr = { k: 'raw', tokens: ['_sample_interval'] };
const ZERO: ReportIr = { k: 'num', value: 0, fraction: 0, negative: false };

function sum(inner: ReportIr): ReportIr {
  return { k: 'call', name: 'SUM', args: [inner] };
}

function weighted(value: ReportIr): ReportIr {
  return { k: 'bin', op: '*', left: SAMPLE_INTERVAL, right: value };
}

function ifZero(condition: ReportIr, then: ReportIr): ReportIr {
  return { k: 'call', name: 'if', args: [condition, then, ZERO] };
}

function scopeName(scope: Scope): string {
  switch (scope) {
    case 'where':
      return 'WHERE';
    case 'group':
      return 'GROUP BY';
    case 'having':
      return 'HAVING';
    case 'order':
      return 'ORDER BY';
    default:
      return 'SELECT';
  }
}

function fail(message: string, offset: number): never {
  throw new ReportSqlError(message, offset);
}

function typed(ir: ReportIr, type: ReportValueType, aggregate: boolean): Typed {
  return { ir, type, aggregate, coded: false, literal: null, text: '' };
}

const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function digitsAt(text: string, start: number, length: number): number | null {
  let value = 0;
  for (let index = start; index < start + length; index++) {
    const code = text.charCodeAt(index);
    if (code < 48 || code > 57) {
      return null;
    }
    value = value * 10 + (code - 48);
  }
  return value;
}

function pad(value: number, length = 2): string {
  return String(value).padStart(length, '0');
}

/** Reads `YYYY-MM-DD` or `YYYY-MM-DD HH:MM:SS` (UTC) into AE's DateTime text. */
export function parseReportTime(text: string): string | null {
  if (text.length !== 10 && text.length !== 19) {
    return null;
  }
  if (text[4] !== '-' || text[7] !== '-') {
    return null;
  }
  const year = digitsAt(text, 0, 4);
  const month = digitsAt(text, 5, 2);
  const day = digitsAt(text, 8, 2);
  let hour = 0;
  let minute = 0;
  let second = 0;
  if (text.length === 19) {
    if (text[10] !== ' ' || text[13] !== ':' || text[16] !== ':') {
      return null;
    }
    const parts = [digitsAt(text, 11, 2), digitsAt(text, 14, 2), digitsAt(text, 17, 2)];
    if (parts.some((part) => part === null)) {
      return null;
    }
    [hour, minute, second] = parts as Array<number>;
  }
  if (year === null || month === null || day === null || year < 1970) {
    return null;
  }
  if (month < 1 || month > 12 || day < 1 || day > MONTH_DAYS[month - 1]) {
    return null;
  }
  if (hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (date.getUTCDate() !== day) {
    return null; // 29 February in a common year
  }
  return `${pad(year, 4)}-${pad(month)}-${pad(day)} ${pad(hour)}:${pad(minute)}:${pad(second)}`;
}

class Checker {
  readonly sensitive = new Set<string>();
  includesPreview = false;
  private aliases = new Map<string, Typed>();
  private readonly options: CheckOptions;

  constructor(options: CheckOptions) {
    this.options = options;
  }

  query(query: ReportQuery): CheckedQuery {
    if (query.select.length > MAX_SELECT_ITEMS) {
      fail(
        `A report may select at most ${MAX_SELECT_ITEMS} columns.`,
        query.select[MAX_SELECT_ITEMS].expr.offset,
      );
    }
    const select: CheckedQuery['select'] = [];
    const items: Array<Typed> = [];
    const names = new Set<string>();
    query.select.forEach((item, index) => {
      const result = this.expr(item.expr, { scope: 'select', inAggregate: false });
      let name: string;
      if (item.alias) {
        name = item.alias.name;
        if (reportColumn(name.toLowerCase()) || isRawSlotName(name.toLowerCase())) {
          fail(`${name} is a column name; pick another name after AS.`, item.alias.offset);
        }
      } else if (item.expr.kind === 'ident') {
        name = item.expr.name.toLowerCase();
      } else {
        fail('Name this expression with AS, for example count() AS hits.', item.expr.offset);
      }
      const lower = name.toLowerCase();
      if (names.has(lower)) {
        fail(`Two columns are named ${name}.`, item.alias?.offset ?? item.expr.offset);
      }
      names.add(lower);
      if (item.alias) {
        this.aliases.set(lower, result);
      }
      items.push(result);
      select.push({ ir: result.ir, column: { name, alias: `c${index + 1}`, type: result.type } });
    });

    let where: ReportIr | null = null;
    if (query.where) {
      const result = this.expr(query.where, { scope: 'where', inAggregate: false });
      this.requireType(result, ['bool'], 'WHERE needs a condition', query.where.offset);
      where = result.ir;
    }

    if (query.groupBy.length > MAX_GROUP_KEYS) {
      fail(
        `GROUP BY may hold at most ${MAX_GROUP_KEYS} terms.`,
        query.groupBy[MAX_GROUP_KEYS].offset,
      );
    }
    const groupBy: Array<ReportIr> = [];
    const groupKeys = new Set<string>();
    for (const term of query.groupBy) {
      const result = this.expr(term, { scope: 'group', inAggregate: false });
      if (result.aggregate) {
        fail('GROUP BY cannot hold an aggregate.', term.offset);
      }
      if (result.literal) {
        fail('GROUP BY takes columns or expressions, not constants.', term.offset);
      }
      const key = irKey(result.ir);
      if (!groupKeys.has(key)) {
        groupKeys.add(key);
        groupBy.push(result.ir);
      }
    }

    let having: Typed | null = null;
    if (query.having) {
      having = this.expr(query.having, { scope: 'having', inAggregate: false });
      this.requireType(having, ['bool'], 'HAVING needs a condition', query.having.offset);
    }

    const aggregated =
      groupBy.length > 0 || having !== null || items.some((item) => item.aggregate);
    if (aggregated) {
      items.forEach((item, index) => {
        this.requireGrouped(item.ir, groupKeys, query.select[index].expr.offset);
      });
      if (having && query.having) {
        this.requireGrouped(having.ir, groupKeys, query.having.offset);
      }
    }

    if (query.orderBy.length > MAX_ORDER_TERMS) {
      fail(
        `ORDER BY may hold at most ${MAX_ORDER_TERMS} terms.`,
        query.orderBy[MAX_ORDER_TERMS].expr.offset,
      );
    }
    const selectKeys = select.map((item) => irKey(item.ir));
    const orderBy: CheckedQuery['orderBy'] = [];
    for (const term of query.orderBy) {
      let index = -1;
      if (term.expr.kind === 'ident') {
        const lower = term.expr.name.toLowerCase();
        index = select.findIndex((item) => item.column.name.toLowerCase() === lower);
      }
      if (index === -1) {
        const result = this.expr(term.expr, { scope: 'order', inAggregate: false });
        index = selectKeys.indexOf(irKey(result.ir));
      }
      if (index === -1) {
        fail('ORDER BY must name a selected column or its alias.', term.expr.offset);
      }
      orderBy.push({ alias: select[index].column.alias, descending: term.descending });
    }

    let limit = Math.min(REPORT_SQL_DEFAULT_LIMIT, this.options.maxRows);
    if (query.limit) {
      if (query.limit.value < 1) {
        fail('LIMIT must be at least 1.', query.limit.offset);
      }
      if (query.limit.value > REPORT_SQL_MAX_LIMIT) {
        fail(`LIMIT may be at most ${REPORT_SQL_MAX_LIMIT}.`, query.limit.offset);
      }
      limit = Math.min(query.limit.value, this.options.maxRows);
    }

    return {
      select,
      where,
      groupBy,
      having: having?.ir ?? null,
      orderBy,
      limit,
      sensitiveColumns: [...this.sensitive].sort(),
      includesPreview: this.includesPreview,
      aggregated,
    };
  }

  // A grouped query may only read a column inside an aggregate or as part of
  // a GROUP BY term.
  private requireGrouped(ir: ReportIr, keys: ReadonlySet<string>, offset: number): void {
    if (ir.k === 'agg' || keys.has(irKey(ir))) {
      return;
    }
    switch (ir.k) {
      case 'raw':
        fail(
          'Every selected column must be in GROUP BY or inside an aggregate such as count().',
          offset,
        );
        break;
      case 'bin':
        this.requireGrouped(ir.left, keys, offset);
        this.requireGrouped(ir.right, keys, offset);
        break;
      case 'nary':
        for (const item of ir.items) {
          this.requireGrouped(item, keys, offset);
        }
        break;
      case 'not':
      case 'neg':
      case 'like':
        this.requireGrouped(ir.operand, keys, offset);
        break;
      case 'in':
        this.requireGrouped(ir.operand, keys, offset);
        break;
      case 'between':
        this.requireGrouped(ir.operand, keys, offset);
        this.requireGrouped(ir.low, keys, offset);
        this.requireGrouped(ir.high, keys, offset);
        break;
      case 'call':
        for (const arg of ir.args) {
          this.requireGrouped(arg, keys, offset);
        }
        break;
      default:
        break;
    }
  }

  private requireType(
    value: Typed,
    allowed: ReadonlyArray<ReportValueType>,
    what: string,
    offset: number,
  ): void {
    if (value.coded) {
      fail(
        'content and cache can only be compared with =, != or IN, selected, or grouped.',
        offset,
      );
    }
    if (!allowed.includes(value.type)) {
      fail(`${what} (got ${describeType(value.type)}).`, offset);
    }
  }

  private expr(expr: ReportExpr, context: Context): Typed {
    switch (expr.kind) {
      case 'number': {
        const value = Number(
          expr.fracDigits ? `${expr.intDigits}.${expr.fracDigits}` : expr.intDigits,
        );
        return {
          ...typed(
            {
              k: 'num',
              value,
              fraction: expr.fracDigits.length,
              negative: expr.negative && value !== 0,
            },
            'number',
            false,
          ),
          literal: 'number',
        };
      }
      case 'string':
        return {
          ...typed({ k: 'str', value: expr.value }, 'string', false),
          literal: 'string',
          text: expr.value,
        };
      case 'bool':
        return typed(
          { k: 'num', value: expr.value ? 1 : 0, fraction: 0, negative: false },
          'bool',
          false,
        );
      case 'ident':
        return this.identifier(expr.name, expr.offset, context);
      case 'compare':
        return this.compare(expr, context);
      case 'arith': {
        const left = this.expr(expr.left, context);
        const right = this.expr(expr.right, context);
        this.requireType(left, ['number'], `${expr.op} needs numbers`, expr.left.offset);
        this.requireType(right, ['number'], `${expr.op} needs numbers`, expr.right.offset);
        return typed(
          { k: 'bin', op: expr.op, left: left.ir, right: right.ir },
          'number',
          left.aggregate || right.aggregate,
        );
      }
      case 'logical': {
        const items = expr.items.map((item) => {
          const result = this.expr(item, context);
          this.requireType(result, ['bool'], `${expr.op} joins conditions`, item.offset);
          return result;
        });
        return typed(
          { k: 'nary', op: expr.op, items: items.map((item) => item.ir) },
          'bool',
          items.some((item) => item.aggregate),
        );
      }
      case 'not': {
        const operand = this.expr(expr.operand, context);
        this.requireType(operand, ['bool'], 'NOT needs a condition', expr.operand.offset);
        return typed({ k: 'not', operand: operand.ir }, 'bool', operand.aggregate);
      }
      case 'neg': {
        const operand = this.expr(expr.operand, context);
        this.requireType(operand, ['number'], 'Unary - needs a number', expr.operand.offset);
        return typed({ k: 'neg', operand: operand.ir }, 'number', operand.aggregate);
      }
      case 'like': {
        const operand = this.expr(expr.operand, context);
        this.requireType(operand, ['string'], 'LIKE needs a text column', expr.operand.offset);
        return typed(
          {
            k: 'like',
            operand: operand.ir,
            pattern: expr.pattern.value,
            negated: expr.negated,
            insensitive: expr.insensitive,
          },
          'bool',
          operand.aggregate,
        );
      }
      case 'in':
        return this.inList(expr, context);
      case 'between': {
        const operand = this.expr(expr.operand, context);
        this.requireType(
          operand,
          ['number', 'time'],
          'BETWEEN needs a number or time',
          expr.operand.offset,
        );
        const low = this.comparable(operand, this.expr(expr.low, context), expr.low.offset);
        const high = this.comparable(operand, this.expr(expr.high, context), expr.high.offset);
        return typed(
          { k: 'between', operand: operand.ir, low: low.ir, high: high.ir, negated: expr.negated },
          'bool',
          operand.aggregate || low.aggregate || high.aggregate,
        );
      }
      case 'call':
        return this.call(expr, context);
      case 'interval':
        return fail('INTERVAL is only allowed inside toStartOfInterval.', expr.offset);
    }
  }

  private identifier(name: string, offset: number, context: Context): Typed {
    const lower = name.toLowerCase();
    if (context.scope === 'group' || context.scope === 'having' || context.scope === 'order') {
      const alias = this.aliases.get(lower);
      if (alias) {
        if (context.scope === 'group' && alias.aggregate) {
          fail(`${name} is an aggregate and cannot be grouped.`, offset);
        }
        if (context.inAggregate && alias.aggregate) {
          fail('Aggregates cannot be nested.', offset);
        }
        return alias;
      }
    }
    const column = reportColumn(lower);
    if (!column) {
      if (isRawSlotName(lower)) {
        fail(
          `${name} is not a column of requests; raw Analytics Engine names are not available.`,
          offset,
        );
      }
      fail(`Unknown column ${name}.`, offset);
    }
    if (column.sensitive) {
      if (this.options.minimal) {
        fail(`${lower} is not recorded on this platform (minimal runtime logs).`, offset);
      }
      this.sensitive.add(lower);
    }
    if (lower === 'is_preview') {
      this.includesPreview = true;
    }
    const result = typed({ k: 'raw', tokens: column.tokens }, column.type, false);
    result.coded = column.type === 'content' || column.type === 'cache';
    return result;
  }

  // A time compared with a string literal reads the literal as a UTC time.
  private comparable(target: Typed, value: Typed, offset: number): Typed {
    if (target.type === 'time' && value.literal === 'string') {
      const time = parseReportTime(value.text);
      if (time === null) {
        fail("Times are written 'YYYY-MM-DD' or 'YYYY-MM-DD HH:MM:SS' (UTC).", offset);
      }
      return typed({ k: 'time', value: time }, 'time', false);
    }
    if (value.coded) {
      this.requireType(value, [], '', offset);
    }
    if (value.type !== target.type) {
      fail(`Cannot compare ${describeType(target.type)} with ${describeType(value.type)}.`, offset);
    }
    return value;
  }

  private codedValue(type: 'content' | 'cache', value: Typed, offset: number): ReportIr {
    if (value.literal !== 'string') {
      fail(`Compare ${type} with a name in quotes, such as '${codedLabels(type)[1]}'.`, offset);
    }
    const code = codedLabels(type).indexOf(value.text);
    if (code === -1) {
      fail(
        `Unknown ${type} name '${value.text}'. Use one of: ${codedLabels(type).join(', ')}.`,
        offset,
      );
    }
    return { k: 'num', value: code, fraction: 0, negative: false };
  }

  private compare(expr: Extract<ReportExpr, { kind: 'compare' }>, context: Context): Typed {
    let left = this.expr(expr.left, context);
    let right = this.expr(expr.right, context);
    let leftOffset = expr.left.offset;
    let rightOffset = expr.right.offset;
    let op: string = expr.op;
    if (right.coded && !left.coded) {
      [left, right] = [right, left];
      [leftOffset, rightOffset] = [rightOffset, leftOffset];
      op = mirror(expr.op);
    }
    if (left.coded) {
      if (op !== '=' && op !== '!=') {
        fail(`${left.type} can only be compared with =, != or IN.`, expr.offset);
      }
      const code = this.codedValue(left.type as 'content' | 'cache', right, rightOffset);
      return typed({ k: 'bin', op, left: left.ir, right: code }, 'bool', left.aggregate);
    }
    if (right.type === 'time' && left.literal === 'string') {
      [left, right] = [right, left];
      [leftOffset, rightOffset] = [rightOffset, leftOffset];
      op = mirror(op);
    }
    this.requireType(
      left,
      ['string', 'number', 'bool', 'time'],
      'Cannot compare this value',
      leftOffset,
    );
    right = this.comparable(left, right, rightOffset);
    return typed(
      { k: 'bin', op, left: left.ir, right: right.ir },
      'bool',
      left.aggregate || right.aggregate,
    );
  }

  private inList(expr: Extract<ReportExpr, { kind: 'in' }>, context: Context): Typed {
    const operand = this.expr(expr.operand, context);
    const items: Array<ReportIr> = [];
    for (const item of expr.items) {
      const value = this.expr(item, context);
      if (operand.coded) {
        items.push(this.codedValue(operand.type as 'content' | 'cache', value, item.offset));
        continue;
      }
      this.requireType(
        operand,
        ['string', 'number'],
        'IN needs a text or number column',
        expr.operand.offset,
      );
      if (value.type !== operand.type) {
        fail(`IN values must be ${describeType(operand.type)}.`, item.offset);
      }
      items.push(value.ir);
    }
    return typed(
      { k: 'in', operand: operand.ir, items, negated: expr.negated },
      'bool',
      operand.aggregate,
    );
  }

  private call(expr: Extract<ReportExpr, { kind: 'call' }>, context: Context): Typed {
    const fn = canonicalFunction(expr.name);
    if (!fn) {
      fail(`Function ${expr.name} is not available in reports.`, expr.offset);
    }
    const arity = (min: number, max = min) => {
      if (expr.args.length < min || expr.args.length > max) {
        const count = min === max ? `${min}` : `${min} to ${max}`;
        fail(`${fn.name} takes ${count} argument${max === 1 ? '' : 's'}.`, expr.offset);
      }
    };
    if (fn.kind === 'aggregate') {
      if (context.scope === 'where' || context.scope === 'group') {
        fail(
          `Aggregates such as ${fn.name}() are not allowed in ${scopeName(context.scope)}.`,
          expr.offset,
        );
      }
      if (context.inAggregate) {
        fail('Aggregates cannot be nested.', expr.offset);
      }
      const inner: Context = { scope: context.scope, inAggregate: true };
      const arg = (index: number, allowed: ReadonlyArray<ReportValueType>, what: string) => {
        const value = this.expr(expr.args[index], inner);
        this.requireType(value, allowed, what, expr.args[index].offset);
        return value;
      };
      const agg = (ir: ReportIr, type: ReportValueType) =>
        typed({ k: 'agg', inner: ir }, type, true);
      switch (fn.name) {
        case 'count':
          if (expr.args.length > 0) {
            fail(
              'count() takes no arguments; use countIf(condition) to count matching rows.',
              expr.offset,
            );
          }
          return agg(sum(SAMPLE_INTERVAL), 'number');
        case 'countIf': {
          arity(1);
          const condition = arg(0, ['bool'], 'countIf needs a condition');
          return agg(sum(ifZero(condition.ir, SAMPLE_INTERVAL)), 'number');
        }
        case 'sum': {
          arity(1);
          const value = arg(0, ['number'], 'sum needs a number');
          return agg(sum(weighted(value.ir)), 'number');
        }
        case 'sumIf': {
          arity(2);
          const value = arg(0, ['number'], 'sumIf needs a number');
          const condition = arg(1, ['bool'], 'sumIf needs a condition');
          return agg(sum(ifZero(condition.ir, weighted(value.ir))), 'number');
        }
        case 'avg': {
          arity(1);
          const value = arg(0, ['number'], 'avg needs a number');
          return agg(
            { k: 'bin', op: '/', left: sum(weighted(value.ir)), right: sum(SAMPLE_INTERVAL) },
            'number',
          );
        }
        case 'avgIf': {
          arity(2);
          const value = arg(0, ['number'], 'avgIf needs a number');
          const condition = arg(1, ['bool'], 'avgIf needs a condition');
          return agg(
            {
              k: 'bin',
              op: '/',
              left: sum(ifZero(condition.ir, weighted(value.ir))),
              right: sum(ifZero(condition.ir, SAMPLE_INTERVAL)),
            },
            'number',
          );
        }
        case 'min':
        case 'max': {
          arity(1);
          const value = arg(
            0,
            ['number', 'time', 'string'],
            `${fn.name} needs a number, time or text`,
          );
          return agg({ k: 'call', name: fn.name, args: [value.ir] }, value.type);
        }
        case 'quantile': {
          arity(2);
          const level = this.expr(expr.args[0], inner);
          const levelIr = level.ir;
          if (
            level.literal !== 'number' ||
            levelIr.k !== 'num' ||
            levelIr.negative ||
            levelIr.value > 1
          ) {
            fail(
              'quantile(level, value) takes a level between 0 and 1, such as 0.95.',
              expr.args[0].offset,
            );
          }
          const value = arg(1, ['number'], 'quantile needs a number');
          return agg(
            {
              k: 'param',
              name: 'quantileExactWeighted',
              params: [levelIr],
              args: [value.ir, SAMPLE_INTERVAL],
            },
            'number',
          );
        }
      }
    }

    const args = (types: ReadonlyArray<ReadonlyArray<ReportValueType>>, what: string) =>
      expr.args.map((argument, index) => {
        const value = this.expr(argument, context);
        this.requireType(value, types[Math.min(index, types.length - 1)], what, argument.offset);
        return value;
      });
    const result = (values: ReadonlyArray<Typed>, type: ReportValueType) =>
      typed(
        { k: 'call', name: fn.name, args: values.map((value) => value.ir) },
        type,
        values.some((value) => value.aggregate),
      );
    switch (fn.name) {
      case 'lower':
      case 'upper':
      case 'lowerUTF8':
      case 'upperUTF8':
        arity(1);
        return result(args([['string']], `${fn.name} needs text`), 'string');
      case 'length':
        arity(1);
        return result(args([['string']], 'length needs text'), 'number');
      case 'empty':
        arity(1);
        return result(args([['string']], 'empty needs text'), 'bool');
      case 'startsWith':
      case 'endsWith':
      case 'position':
        arity(2);
        return result(
          args([['string'], ['string']], `${fn.name} needs text`),
          fn.name === 'position' ? 'number' : 'bool',
        );
      case 'substring':
        arity(2, 3);
        return result(
          args([['string'], ['number']], 'substring takes (text, start[, length])'),
          'string',
        );
      case 'if': {
        arity(3);
        const [condition, then, otherwise] = expr.args.map((argument) =>
          this.expr(argument, context),
        );
        this.requireType(condition, ['bool'], 'if needs a condition first', expr.args[0].offset);
        this.requireType(
          then,
          ['string', 'number', 'bool', 'time'],
          'if cannot return this value',
          expr.args[1].offset,
        );
        const other = this.comparable(then, otherwise, expr.args[2].offset);
        return result([condition, then, other], then.type);
      }
      case 'toStartOfInterval': {
        arity(2);
        const time = this.expr(expr.args[0], context);
        this.requireType(time, ['time'], 'toStartOfInterval needs a time', expr.args[0].offset);
        const interval = expr.args[1];
        if (interval.kind !== 'interval') {
          return fail(
            'toStartOfInterval takes (time, INTERVAL n MINUTE|HOUR|DAY).',
            interval.offset,
          );
        }
        const unit = interval.unit.toUpperCase();
        if (!INTERVAL_UNITS.includes(unit)) {
          fail('INTERVAL takes a unit: MINUTE, HOUR or DAY.', interval.offset);
        }
        if (interval.amount < 1 || interval.amount > MAX_INTERVAL_AMOUNT) {
          fail(`INTERVAL takes a whole number from 1 to ${MAX_INTERVAL_AMOUNT}.`, interval.offset);
        }
        return typed(
          {
            k: 'call',
            name: fn.name,
            args: [time.ir, { k: 'interval', amount: interval.amount, unit }],
          },
          'time',
          time.aggregate,
        );
      }
      case 'toStartOfFiveMinutes':
      case 'toStartOfFifteenMinutes':
      case 'toStartOfHour':
      case 'toStartOfDay':
      case 'toStartOfWeek':
      case 'toStartOfMonth':
        arity(1);
        return result(args([['time']], `${fn.name} needs a time`), 'time');
      case 'toHour':
      case 'toDayOfWeek':
        arity(1);
        return result(args([['time']], `${fn.name} needs a time`), 'number');
    }
  }
}

function mirror(op: string): string {
  switch (op) {
    case '<':
      return '>';
    case '<=':
      return '>=';
    case '>':
      return '<';
    case '>=':
      return '<=';
    default:
      return op;
  }
}

function describeType(type: ReportValueType): string {
  switch (type) {
    case 'string':
      return 'text';
    case 'bool':
      return 'a condition';
    case 'number':
      return 'a number';
    case 'time':
      return 'a time';
    default:
      return type;
  }
}

export function checkReportQuery(query: ReportQuery, options: CheckOptions): CheckedQuery {
  return new Checker(options).query(query);
}
