// Checker for the Void SQL dialect: AST to typed IR. It resolves friendly
// columns to fixed AE expressions, checks types and the function allow-list,
// rewrites aggregates for AE sampling, tracks sensitive columns, applies the
// minimal-mode block, and enforces the GROUP BY / ORDER BY / LIMIT rules.
//
// Analytics Engine rules found live, which the output must follow:
// - GROUP BY takes only column names and SELECT aliases, never an expression;
// - ORDER BY refuses an aggregate expression (it already takes aliases only);
// - WHERE refuses toUInt32 ( blob4 ) with a type error, so status is compared as text;
// - both branches of if() must have the same type.

import { formatAnalyticsDate } from '../../routes/usage.ts';
import {
  INTERVAL_UNITS,
  SCALAR_SIGNATURES,
  STATUS_TEXT_SLOT,
  canonicalFunction,
  cloudflareColumnHint,
  codedLabels,
  isRawSlotName,
  reportColumn,
} from './columns.ts';
import type { ReportValueType } from './columns.ts';
import { irKey } from './emit.ts';
import type { ReportIr } from './emit.ts';
import { ReportSqlError, isDigits } from './lexer.ts';
import type { ReportExpr, ReportQuery } from './parser.ts';

/** Hard cap on result rows; a revision's LIMIT may not exceed it. */
export const REPORT_SQL_MAX_LIMIT = 10_000;
/** Rows when the query has no LIMIT. */
const REPORT_SQL_DEFAULT_LIMIT = 100;
const MAX_SELECT_ITEMS = 50;
const MAX_GROUP_KEYS = 20;
const MAX_ORDER_TERMS = 10;
const MAX_INTERVAL_AMOUNT = 1000;

export interface ReportColumnInfo {
  /** Output name: the alias, or the column name for a bare column. */
  name: string;
  /** Generated alias in the emitted SQL. */
  alias: string;
  type: ReportValueType;
}

export interface CheckedQuery {
  select: Array<{ ir: ReportIr; column: ReportColumnInfo }>;
  where: ReportIr | null;
  /** One token per term: a `cN` alias or a bare column slot. */
  groupBy: Array<string>;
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
}

type Scope = 'select' | 'where' | 'group' | 'having' | 'order';

interface Context {
  scope: Scope;
  inAggregate: boolean;
}

const WHERE: Context = { scope: 'where', inAggregate: false };
const HAVING: Context = { scope: 'having', inAggregate: false };

const SAMPLE_INTERVAL: ReportIr = { k: 'raw', tokens: ['_sample_interval'] };
function num(value: number, fraction = 0, negative = false): ReportIr {
  return { k: 'num', value, fraction, negative };
}

const ZERO = num(0);

function sum(inner: ReportIr): ReportIr {
  return { k: 'call', name: 'SUM', args: [inner] };
}

function weighted(weight: ReportIr, value: ReportIr): ReportIr {
  return { k: 'bin', op: '*', left: weight, right: value };
}

function ifZero(condition: ReportIr, then: ReportIr): ReportIr {
  return { k: 'call', name: 'if', args: [condition, then, ZERO] };
}

const STATUS_IN_WHERE =
  'In WHERE, compare status with a whole number from 100 to 599, for example status >= 400.';
const STATUS_TEXT: ReportIr = { k: 'raw', tokens: [STATUS_TEXT_SLOT] };

// A status code literal as the text AE stores in the status slot. Three
// digits on both sides keep text order the same as number order.
function statusText(ir: ReportIr): ReportIr | null {
  if (ir.k !== 'num' || ir.negative || !Number.isInteger(ir.value)) {
    return null;
  }
  return ir.value >= 100 && ir.value <= 599 ? { k: 'str', value: String(ir.value) } : null;
}

function fail(message: string, offset: number): never {
  throw new ReportSqlError(message, offset);
}

function typed(ir: ReportIr, type: ReportValueType, aggregate: boolean): Typed {
  return { ir, type, aggregate };
}

/** A bare `content` or `cache` column, or an alias of one. */
function isCoded(value: Typed): boolean {
  return value.type === 'content' || value.type === 'cache';
}

/** A string or number literal (a bool literal is also `num`, typed bool). */
function isLiteral(value: Typed): boolean {
  return value.ir.k === 'str' || (value.ir.k === 'num' && value.type === 'number');
}

const MIRROR = new Map([
  ['<', '>'],
  ['<=', '>='],
  ['>', '<'],
  ['>=', '<='],
]);

const TYPE_NAMES: Record<ReportValueType, string> = {
  string: 'text',
  bool: 'a condition',
  number: 'a number',
  time: 'a time',
  content: 'content',
  cache: 'cache',
};

// A round trip through Date rejects bad separators and out-of-range fields,
// including 29 February in a common year: any of them changes the text.
/** Reads `YYYY-MM-DD` or `YYYY-MM-DD HH:MM:SS` (UTC) into AE's DateTime text. */
function parseReportTime(text: string): string | null {
  const full = text.length === 10 ? `${text} 00:00:00` : text;
  if (full.length !== 19) {
    return null;
  }
  const parts = [0, 5, 8, 11, 14, 17].map((at) => full.slice(at, at === 0 ? 4 : at + 2));
  const [year, month, day, hour, minute, second] = parts.map(Number);
  if (!parts.every(isDigits) || year < 1970) {
    return null;
  }
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return formatAnalyticsDate(date) === full ? full : null;
}

class Checker {
  readonly sensitive = new Set<string>();
  includesPreview = false;
  private aliases = new Map<string, Typed>();
  /** Each `status` read in WHERE and its offset, until it is rewritten to text. */
  private readonly whereStatus = new Map<ReportIr, number>();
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

    const where = query.where
      ? this.statusAsText(this.typedAs(query.where, WHERE, ['bool'], 'WHERE needs a condition').ir)
      : null;
    const leftover = [...this.whereStatus.values()];
    if (leftover.length > 0) {
      fail(STATUS_IN_WHERE, Math.min(...leftover));
    }

    if (query.groupBy.length > MAX_GROUP_KEYS) {
      fail(
        `GROUP BY may hold at most ${MAX_GROUP_KEYS} terms.`,
        query.groupBy[MAX_GROUP_KEYS].expr.offset,
      );
    }
    const selectKeys = select.map((item) => irKey(item.ir));
    const groupBy: Array<string> = [];
    const groupKeys = new Set<string>();
    for (const term of query.groupBy) {
      const offset = term.expr.offset;
      const result = this.expr(term.expr, { scope: 'group', inAggregate: false });
      if (result.aggregate) {
        fail('GROUP BY cannot hold an aggregate.', offset);
      }
      if (isLiteral(result)) {
        fail('GROUP BY takes columns or expressions, not constants.', offset);
      }
      const key = irKey(result.ir);
      if (groupKeys.has(key)) {
        continue;
      }
      groupKeys.add(key);
      // AE takes only column names and SELECT aliases here: a selected term is
      // grouped by every alias it has, any other term must be a bare column.
      const aliases = select
        .filter((_, index) => selectKeys[index] === key)
        .map((item) => item.column.alias);
      if (aliases.length > 0) {
        groupBy.push(...aliases);
      } else if (result.ir.k === 'raw' && result.ir.tokens.length === 1) {
        groupBy.push(result.ir.tokens[0]);
      } else {
        fail(
          `GROUP BY ${term.text} must also be in SELECT; select it with an alias and group by that alias.`,
          offset,
        );
      }
    }

    const having = query.having
      ? this.typedAs(query.having, HAVING, ['bool'], 'HAVING needs a condition')
      : null;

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

  // Analytics Engine refuses toUInt32 ( blob4 ) anywhere in WHERE but compares
  // the text slot. Through AND, OR and NOT, a comparison of status with a code
  // from 100 to 599 becomes the same comparison on the slot; each status it
  // rewrites leaves `whereStatus`, and any status left over is refused.
  private statusAsText(ir: ReportIr): ReportIr {
    const isStatus = (node: ReportIr) => this.whereStatus.has(node);
    const rewrite = (status: ReportIr, built: ReportIr): ReportIr => {
      this.whereStatus.delete(status);
      return built;
    };
    switch (ir.k) {
      case 'nary':
        return { ...ir, items: ir.items.map((item) => this.statusAsText(item)) };
      case 'not':
        return { ...ir, operand: this.statusAsText(ir.operand) };
      case 'bin': {
        if (isStatus(ir.left)) {
          const code = statusText(ir.right);
          return code ? rewrite(ir.left, { ...ir, left: STATUS_TEXT, right: code }) : ir;
        }
        if (isStatus(ir.right)) {
          const code = statusText(ir.left);
          const op = MIRROR.get(ir.op) ?? ir.op;
          return code ? rewrite(ir.right, { ...ir, op, left: STATUS_TEXT, right: code }) : ir;
        }
        return ir;
      }
      case 'in': {
        const codes = ir.items.map(statusText);
        return isStatus(ir.operand) && codes.every((code): code is ReportIr => code !== null)
          ? rewrite(ir.operand, { ...ir, operand: STATUS_TEXT, items: codes })
          : ir;
      }
      case 'between': {
        const low = statusText(ir.low);
        const high = statusText(ir.high);
        return isStatus(ir.operand) && low && high
          ? rewrite(ir.operand, { ...ir, operand: STATUS_TEXT, low, high })
          : ir;
      }
      default:
        return ir;
    }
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
    if (isCoded(value)) {
      fail(
        'content and cache can only be compared with =, != or IN, selected, or grouped.',
        offset,
      );
    }
    if (!allowed.includes(value.type)) {
      fail(`${what} (got ${TYPE_NAMES[value.type]}).`, offset);
    }
  }

  private typedAs(
    expr: ReportExpr,
    context: Context,
    allowed: ReadonlyArray<ReportValueType>,
    what: string,
  ): Typed {
    const value = this.expr(expr, context);
    this.requireType(value, allowed, what, expr.offset);
    return value;
  }

  private expr(expr: ReportExpr, context: Context): Typed {
    switch (expr.kind) {
      case 'number': {
        const value = Number(`${expr.intDigits}.${expr.fracDigits}`);
        const negative = expr.negative && value !== 0;
        return typed(num(value, expr.fracDigits.length, negative), 'number', false);
      }
      case 'string':
        return typed({ k: 'str', value: expr.value }, 'string', false);
      case 'bool':
        return typed(num(expr.value ? 1 : 0), 'bool', false);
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
        const items = expr.items.map((item) =>
          this.typedAs(item, context, ['bool'], `${expr.op} joins conditions`),
        );
        return typed(
          { k: 'nary', op: expr.op, items: items.map((item) => item.ir) },
          'bool',
          items.some((item) => item.aggregate),
        );
      }
      case 'not': {
        const operand = this.typedAs(expr.operand, context, ['bool'], 'NOT needs a condition');
        return typed({ k: 'not', operand: operand.ir }, 'bool', operand.aggregate);
      }
      case 'neg': {
        const operand = this.typedAs(expr.operand, context, ['number'], 'Unary - needs a number');
        return typed({ k: 'neg', operand: operand.ir }, 'number', operand.aggregate);
      }
      case 'like': {
        const operand = this.typedAs(expr.operand, context, ['string'], 'LIKE needs a text column');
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
        const operand = this.typedAs(
          expr.operand,
          context,
          ['number', 'time'],
          'BETWEEN needs a number or time',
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
      const hint = cloudflareColumnHint(name);
      if (hint) {
        fail(`Unknown column "${name}". ${hint}`, offset);
      }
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
    const ir: ReportIr = { k: 'raw', tokens: column.tokens };
    if (lower === 'status' && context.scope === 'where') {
      this.whereStatus.set(ir, offset);
    }
    return typed(ir, column.type, false);
  }

  // A time compared with a string literal reads the literal as a UTC time.
  private comparable(target: Typed, value: Typed, offset: number): Typed {
    if (target.type === 'time' && value.ir.k === 'str') {
      const time = parseReportTime(value.ir.value);
      if (time === null) {
        fail("Times are written 'YYYY-MM-DD' or 'YYYY-MM-DD HH:MM:SS' (UTC).", offset);
      }
      return typed({ k: 'time', value: time }, 'time', false);
    }
    if (isCoded(value)) {
      this.requireType(value, [], '', offset);
    }
    if (value.type !== target.type) {
      fail(`Cannot compare ${TYPE_NAMES[target.type]} with ${TYPE_NAMES[value.type]}.`, offset);
    }
    return value;
  }

  private codedValue(type: 'content' | 'cache', value: Typed, offset: number): ReportIr {
    if (value.ir.k !== 'str') {
      fail(`Compare ${type} with a name in quotes, such as '${codedLabels(type)[1]}'.`, offset);
    }
    const code = codedLabels(type).indexOf(value.ir.value);
    if (code === -1) {
      fail(
        `Unknown ${type} name '${value.ir.value}'. Use one of: ${codedLabels(type).join(', ')}.`,
        offset,
      );
    }
    return num(code);
  }

  private compare(expr: Extract<ReportExpr, { kind: 'compare' }>, context: Context): Typed {
    let left = this.expr(expr.left, context);
    let right = this.expr(expr.right, context);
    let leftOffset = expr.left.offset;
    let rightOffset = expr.right.offset;
    let op: string = expr.op;
    const swap = () => {
      [left, right] = [right, left];
      [leftOffset, rightOffset] = [rightOffset, leftOffset];
      op = MIRROR.get(op) ?? op;
    };
    if (isCoded(right) && !isCoded(left)) {
      swap();
    }
    if (isCoded(left)) {
      if (op !== '=' && op !== '!=') {
        fail(`${left.type} can only be compared with =, != or IN.`, expr.offset);
      }
      const code = this.codedValue(left.type as 'content' | 'cache', right, rightOffset);
      return typed({ k: 'bin', op, left: left.ir, right: code }, 'bool', left.aggregate);
    }
    if (right.type === 'time' && left.ir.k === 'str') {
      swap();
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
      if (isCoded(operand)) {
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
        fail(`IN values must be ${TYPE_NAMES[operand.type]}.`, item.offset);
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
          `Aggregates such as ${fn.name}() are not allowed in ${context.scope === 'where' ? 'WHERE' : 'GROUP BY'}.`,
          expr.offset,
        );
      }
      if (context.inAggregate) {
        fail('Aggregates cannot be nested.', expr.offset);
      }
      const inner: Context = { scope: context.scope, inAggregate: true };
      const arg = (index: number, allowed: ReadonlyArray<ReportValueType>, what: string) =>
        this.typedAs(expr.args[index], inner, allowed, what);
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
        case 'sum':
        case 'sumIf':
        case 'avg':
        case 'avgIf': {
          const conditional = fn.name === 'sumIf' || fn.name === 'avgIf';
          arity(conditional ? 2 : 1);
          const value = arg(0, ['number'], `${fn.name} needs a number`);
          const condition = conditional ? arg(1, ['bool'], `${fn.name} needs a condition`) : null;
          // The condition gates the weight, not the value: AE needs both if()
          // branches of one type, and the weight is always an integer.
          const weight = condition ? ifZero(condition.ir, SAMPLE_INTERVAL) : SAMPLE_INTERVAL;
          const total = sum(weighted(weight, value.ir));
          return agg(
            fn.name === 'sum' || fn.name === 'sumIf'
              ? total
              : { k: 'bin', op: '/', left: total, right: sum(weight) },
            'number',
          );
        }
        // Analytics Engine refuses min and max of a string. MAX(timestamp) already runs in routes/usage.ts.
        case 'min':
        case 'max': {
          arity(1);
          const value = arg(0, ['number', 'time'], `${fn.name} needs a number or time`);
          return agg({ k: 'call', name: fn.name, args: [value.ir] }, value.type);
        }
        case 'quantile': {
          arity(2);
          const level = this.expr(expr.args[0], inner);
          const levelIr = level.ir;
          if (
            level.type !== 'number' ||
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
      expr.args.map((argument, index) =>
        this.typedAs(argument, context, types[Math.min(index, types.length - 1)], what),
      );
    const result = (values: ReadonlyArray<Typed>, type: ReportValueType) =>
      typed(
        { k: 'call', name: fn.name, args: values.map((value) => value.ir) },
        type,
        values.some((value) => value.aggregate),
      );
    switch (fn.name) {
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
        const time = this.typedAs(
          expr.args[0],
          context,
          ['time'],
          'toStartOfInterval needs a time',
        );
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
      default: {
        const [min, max, types, type, what] = SCALAR_SIGNATURES[fn.name];
        arity(min, max);
        return result(args(types, `${fn.name} ${what}`), type);
      }
    }
  }
}

export function checkReportQuery(query: ReportQuery, options: CheckOptions): CheckedQuery {
  return new Checker(options).query(query);
}
