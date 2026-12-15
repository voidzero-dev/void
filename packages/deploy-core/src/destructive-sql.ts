import { tokenizeSql } from './sql-tokenize.ts';

/**
 * Statements that remove or overwrite data or schema objects. A migration containing one needs
 * the `-- void:allow-destructive` pragma, locally and on deploy.
 */
const DESTRUCTIVE_PATTERNS = [
  /\bDROP\s+TABLE\b/i,
  /\bDROP\s+VIEW\b/i,
  /\bDROP\s+INDEX\b/i,
  /\bDROP\s+TRIGGER\b/i,
  /\bDROP\s+COLUMN\b/i,
  // Match all three destructive RENAME forms SQLite accepts: `RENAME TO …` (table rename),
  // `RENAME COLUMN …` (column rename), and the legacy naked-column form `RENAME <old_col> TO
  // <new_col>` (no `COLUMN` keyword). Quoted identifiers are replaced by a placeholder, so quoted
  // forms match the same pattern. `[^;]` keeps each lookahead inside one statement. The legacy
  // branch requires a following `TO`, so `ALTER TABLE x ADD COLUMN rename TEXT` does not match.
  // PostgreSQL's `RENAME CONSTRAINT … TO …` and MySQL's `RENAME INDEX|KEY … TO …` count too.
  /\bALTER\s+TABLE\b[^;]*?\bRENAME\s+(?:TO\b|COLUMN\b|CONSTRAINT\b|INDEX\b|KEY\b|[^;\s]+\s+TO\b)/i,
  /\bTRUNCATE\b/i,
  // `INSERT OR REPLACE` silently deletes any row whose primary key collides with the insert.
  /\bINSERT\s+OR\s+REPLACE\b/i,
];

const IDENTIFIER_PLACEHOLDER = /^"_(\d+)"$/;
const TRIGGER_NAME = String.raw`(?:(?:"_\d+"|[A-Za-z_][\w$]*)\s*\.\s*)?("_\d+"|[A-Za-z_][\w$]*)`;
const CREATE_TRIGGER = new RegExp(
  String.raw`^CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\s+(?:IF\s+NOT\s+EXISTS\s+)?${TRIGGER_NAME}`,
  'i',
);
const DROP_TRIGGER = new RegExp(
  String.raw`^DROP\s+TRIGGER\s+(?:IF\s+EXISTS\s+)?${TRIGGER_NAME}\s*$`,
  'i',
);

/**
 * Replace comments with a space, strings with `''`, and each quoted identifier with `"_<n>"`,
 * where `identifiers[n]` holds its name. Keywords inside literals then cannot match a pattern, a
 * `;` inside one cannot end a statement, and `DROP/**\/TABLE` cannot collapse to `DROPTABLE`.
 */
function neutralizeSql(sql: string) {
  let code = '';
  const identifiers: Array<string> = [];
  for (const segment of tokenizeSql(sql)) {
    if (segment.kind === 'sql') {
      code += sql.slice(segment.start, segment.end);
    } else if (segment.kind === 'string') {
      code += "''";
    } else if (segment.kind === 'ident-quote') {
      const body = sql.slice(segment.start + 1, segment.end - 1);
      identifiers.push(
        segment.open === '[' ? body : body.replaceAll(segment.open.repeat(2), segment.open),
      );
      code += `"_${identifiers.length - 1}"`;
    } else {
      code += ' ';
    }
  }
  return { code, identifiers };
}

/** The SQL dialects whose migrations Void checks. */
export type DestructiveSqlDialect = 'sqlite' | 'postgresql' | 'mysql';

/**
 * Split neutralized SQL into statements. For SQLite, a trigger's `BEGIN … END` body stays in one;
 * other dialects split at every `;`.
 */
function splitStatements(code: string, dialect: DestructiveSqlDialect): Array<string> {
  const statements: Array<string> = [];
  let start = 0;
  while (start < code.length) {
    // A trigger without a closing `END` is split at its first `;`, so no later statement hides in it.
    const bodyEnd =
      dialect === 'sqlite' &&
      /^\s*CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i.test(code.slice(start))
        ? findTriggerBodyEnd(code, start)
        : -1;
    let end = code.indexOf(';', bodyEnd === -1 ? start : bodyEnd);
    if (end === -1) {
      end = code.length;
    }
    const statement = code.slice(start, end).trim();
    if (statement) {
      statements.push(statement);
    }
    start = end + 1;
  }
  return statements;
}

/**
 * The offset after the `END` that closes a trigger body, or -1. `CASE … END` may nest inside.
 * The body must open before the trigger's first `;`, so a trigger without one can't swallow the
 * statements after it.
 */
function findTriggerBodyEnd(code: string, start: number): number {
  const words = /[A-Za-z_][\w$]*|;/g;
  words.lastIndex = start;
  let inBody = false;
  let caseDepth = 0;
  for (let match = words.exec(code); match; match = words.exec(code)) {
    const word = match[0].toUpperCase();
    if (!inBody) {
      if (word === ';') {
        return -1;
      }
      inBody = word === 'BEGIN';
    } else if (word === 'CASE') {
      caseDepth++;
    } else if (word === 'END') {
      if (caseDepth === 0) {
        return words.lastIndex;
      }
      caseDepth--;
    }
  }
  return -1;
}

function hasTopLevelKeyword(statement: string, keyword: string): boolean {
  let depth = 0;
  for (let index = 0; index < statement.length; index++) {
    const character = statement[index];
    if (character === '(') {
      depth++;
      continue;
    }
    if (character === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (
      depth === 0 &&
      statement.slice(index, index + keyword.length).toUpperCase() === keyword &&
      !/[A-Z0-9_]/i.test(statement[index - 1] ?? '') &&
      !/[A-Z0-9_]/i.test(statement[index + keyword.length] ?? '')
    ) {
      return true;
    }
  }
  return false;
}

function hasUnboundedWrite(statement: string): boolean {
  // Referential actions in table definitions are not UPDATE/DELETE statements.
  // ALTER TABLE ADD ... REFERENCES may declare them outside parentheses, too.
  if (/^(?:CREATE\s+(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?|ALTER\s+)TABLE\b/i.test(statement)) {
    return false;
  }
  if (/\bDELETE\s+FROM\b/i.test(statement)) {
    return !hasTopLevelKeyword(statement, 'WHERE');
  }
  if (/\bUPDATE\b[\s\S]*\bSET\b/i.test(statement)) {
    return !hasTopLevelKeyword(statement, 'WHERE');
  }
  return false;
}

/**
 * Whether migration SQL contains a destructive statement.
 *
 * For SQLite, a trigger's body is stored, not run, so `CREATE TRIGGER` is never destructive, and
 * `DROP TRIGGER x` is not destructive when the same migration creates `x` again: that replaces
 * the trigger. PostgreSQL and MySQL triggers are checked like any other statement.
 */
export function isDestructiveSql(sql: string, dialect: DestructiveSqlDialect): boolean {
  const { code, identifiers } = neutralizeSql(sql.replaceAll(/\r\n?/g, '\n'));
  const statements = splitStatements(code, dialect);
  const sqlite = dialect === 'sqlite';
  const name = (token: string) => {
    const index = IDENTIFIER_PLACEHOLDER.exec(token)?.[1];
    return (index === undefined ? token : identifiers[Number(index)]).toLowerCase();
  };
  const created = new Set<string>();
  for (const statement of sqlite ? statements : []) {
    const match = CREATE_TRIGGER.exec(statement);
    if (match) {
      created.add(name(match[1]));
    }
  }
  return statements.some((statement) => {
    if (sqlite && CREATE_TRIGGER.test(statement)) {
      return false;
    }
    const drop = sqlite ? DROP_TRIGGER.exec(statement) : null;
    if (drop && created.has(name(drop[1]))) {
      return false;
    }
    return (
      DESTRUCTIVE_PATTERNS.some((pattern) => pattern.test(statement)) ||
      hasUnboundedWrite(statement)
    );
  });
}
