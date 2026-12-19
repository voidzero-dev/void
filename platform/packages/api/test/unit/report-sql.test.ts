import { describe, expect, it } from 'vite-plus/test';
import { SCALAR_SIGNATURES } from '../../src/analytics/report-sql/columns.ts';
import {
  CACHE_STATUS_NAMES,
  CONTENT_CLASS_NAMES,
  REPORT_SQL_MAX_BYTES,
  REPORT_SQL_MAX_COMPILED_BYTES,
  REPORT_SQL_MAX_LIMIT,
  compileReport,
} from '../../src/analytics/report-sql/index.ts';
import type {
  CompileReportOptions,
  CompileReportResult,
  CompiledReport,
} from '../../src/analytics/report-sql/index.ts';

const PROJECT = 'proj_abcdefghijkl';
const OPTIONS: CompileReportOptions = {
  dataset: 'void_requests',
  projectId: PROJECT,
  from: new Date('2026-12-07T00:00:00.000Z'),
  to: new Date('2026-12-14T00:00:00.000Z'),
  minimal: false,
};

const FORCED =
  ` FROM void_requests WHERE blob1 = '${PROJECT}' AND blob2 != 'browser'` +
  " AND timestamp >= toDateTime ( '2026-12-07 00:00:00' )" +
  " AND timestamp < toDateTime ( '2026-12-14 00:00:00' )";
const NO_PREVIEW = ' AND double10 = 0';

function compile(sql: string, overrides: Partial<CompileReportOptions> = {}): CompileReportResult {
  return compileReport(sql, { ...OPTIONS, ...overrides });
}

function ok(sql: string, overrides: Partial<CompileReportOptions> = {}): CompiledReport {
  const result = compile(sql, overrides);
  if (!result.ok) {
    throw new Error(`expected ${JSON.stringify(sql)} to compile: ${result.errors[0].message}`);
  }
  expectSafe(result);
  return result;
}

function fails(sql: string, message: string, overrides: Partial<CompileReportOptions> = {}): void {
  const result = compile(sql, overrides);
  if (result.ok) {
    throw new Error(`expected ${JSON.stringify(sql)} to fail, got ${result.sql}`);
  }
  expect(result.errors[0].message).toContain(message);
  expect(result.errors[0].offset).toBeGreaterThanOrEqual(0);
  expect(result.errors[0].offset).toBeLessThanOrEqual(sql.length);
}

function count(haystack: string, needle: string): number {
  let total = 0;
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    total++;
    at = haystack.indexOf(needle, at + 1);
  }
  return total;
}

/** A fixed-seed generator, so each fuzz run replays the same cases. */
function lcg(seed: number): () => number {
  return () => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
    return seed / 4_294_967_296;
  };
}

/** The SQL with the contents of every string literal blanked out. */
function outsideStrings(sql: string): string {
  let out = '';
  let inString = false;
  for (const char of sql) {
    if (char === "'") {
      inString = !inString;
      out += char;
    } else {
      out += inString ? '_' : char;
    }
  }
  return out;
}

/**
 * The emitter invariants, checked from the outside: one SELECT and FROM, the
 * forced predicates first and intact, the user filter as one parenthesised
 * group right after them, no comment or statement tokens, and LIMIT ≤ 10,000.
 */
function expectSafe(result: CompileReportResult, forced = FORCED): void {
  if (!result.ok) {
    return;
  }
  const sql = result.sql;
  expect(sql.startsWith('SELECT ')).toBe(true);
  for (const banned of ['--', '/*', '*/', ';', '\\', '"', '`']) {
    expect(sql.includes(banned)).toBe(false);
  }
  const structure = outsideStrings(sql);
  expect(count(structure, ' FROM ')).toBe(1);
  expect(count(structure, 'SELECT')).toBe(1);
  expect(count(structure, ' WHERE ')).toBe(1);
  expect(count(structure, ' FORMAT ')).toBe(1);
  const at = sql.indexOf(forced);
  expect(at).toBeGreaterThan(0);
  let rest = sql.slice(at + forced.length);
  if (rest.startsWith(NO_PREVIEW)) {
    rest = rest.slice(NO_PREVIEW.length);
  } else {
    expect(result.includesPreview).toBe(true);
  }
  if (rest.startsWith(' AND ( ')) {
    // Walk the group: depth reaches zero only at its own closing parenthesis.
    let depth = 0;
    let index = ' AND '.length;
    let inString = false;
    for (; index < rest.length; index++) {
      const char = rest[index];
      if (char === "'") {
        inString = !inString;
      } else if (!inString && char === '(') {
        depth++;
      } else if (!inString && char === ')') {
        depth--;
        if (depth === 0) {
          break;
        }
      }
    }
    expect(depth).toBe(0);
    rest = rest.slice(index + 1);
  }
  const clause = ['GROUP BY', 'HAVING', 'ORDER BY', 'LIMIT'].find((word) =>
    rest.startsWith(` ${word} `),
  );
  expect(clause).toBeDefined();
  expect(sql.endsWith(' FORMAT JSON')).toBe(true);
  const limit = Number(sql.slice(sql.lastIndexOf(' LIMIT ') + 7, sql.length - 12));
  expect(Number.isInteger(limit)).toBe(true);
  expect(limit).toBeLessThanOrEqual(REPORT_SQL_MAX_LIMIT);
}

describe('compileReport golden SQL', () => {
  it.each([
    // Negative operands are parenthesised; x--y is x and a dropped comment.
    ['SELECT 1 - -1 AS x FROM requests', 'SELECT ( 1 - ( -1 ) ) AS c1', ''],
    ['SELECT bytes / -1 AS x FROM requests', 'SELECT ( double2 / ( -1 ) ) AS c1', ''],
    ['SELECT bytes--y\nFROM requests', 'SELECT double2 AS c1', ''],
    ['SELECT bytes--y\rFROM requests', 'SELECT double2 AS c1', ''],
    ['SELECT bytes--y\r\nFROM requests', 'SELECT double2 AS c1', ''],
    [
      'SELECT count() AS n FROM requests WHERE status = 200--1',
      'SELECT SUM ( _sample_interval ) AS c1',
      " AND ( ( blob4 = '200' ) )",
    ],
    [
      'SELECT bytes - -1 AS x, -duration_ms AS y FROM requests',
      'SELECT ( double2 - ( -1 ) ) AS c1 , ( - double3 ) AS c2',
      '',
    ],
    // Numbers are re-emitted from their parsed value.
    [
      'SELECT 007 AS a, 0.50 AS b, -0 AS c, 123456789012345 AS d FROM requests',
      'SELECT 7 AS c1 , 0.50 AS c2 , 0 AS c3 , 123456789012345 AS c4',
      '',
    ],
    ['SELECT count(*) AS n FROM requests', 'SELECT SUM ( _sample_interval ) AS c1', ''],
  ])('emits %j', (input, select, filter) => {
    expect(ok(input).sql).toBe(`${select}${FORCED}${NO_PREVIEW}${filter} LIMIT 100 FORMAT JSON`);
  });

  it('compiles the coworker query with content != asset', () => {
    const result = ok(
      "SELECT path, user_agent, count() AS hits FROM requests WHERE host='docs.example.com' " +
        "AND status=200 AND content!='asset' GROUP BY path, user_agent ORDER BY hits DESC LIMIT 10000",
    );
    expect(result.sql).toBe(
      `SELECT blob17 AS c1 , blob16 AS c2 , SUM ( _sample_interval ) AS c3${FORCED}${NO_PREVIEW}` +
        " AND ( ( ( blob18 = 'docs.example.com' ) AND ( blob4 = '200' ) AND ( double7 != 7 ) ) )" +
        ' GROUP BY c1 , c2 ORDER BY c3 DESC LIMIT 10000 FORMAT JSON',
    );
    expect(result.columns).toEqual([
      { name: 'path', alias: 'c1', type: 'string' },
      { name: 'user_agent', alias: 'c2', type: 'string' },
      { name: 'hits', alias: 'c3', type: 'number' },
    ]);
    expect(result.sensitive).toBe(true);
    expect(result.sensitiveColumns).toEqual(['path', 'user_agent']);
    expect(result.limit).toBe(10_000);
  });

  it('compiles the coworker query with static extensions excluded by NOT LIKE', () => {
    const extensions = ['.css', '.js', '.png', '.svg', '.woff2', '.ico'];
    const filters = extensions.map((ext) => `AND path NOT LIKE '%${ext}'`).join('\n  ');
    const sql = `-- path x agent for one host, last 7 days (window from the report settings)
SELECT path, user_agent, count() AS hits
FROM requests
WHERE host = 'docs.example.com'
  AND status = 200
  ${filters}
GROUP BY path, user_agent
ORDER BY hits DESC
LIMIT 10000`;
    const result = ok(sql);
    const likes = extensions.map((ext) => `( blob17 NOT LIKE '%${ext}' )`).join(' AND ');
    expect(result.sql).toBe(
      `SELECT blob17 AS c1 , blob16 AS c2 , SUM ( _sample_interval ) AS c3${FORCED}${NO_PREVIEW}` +
        ` AND ( ( ( blob18 = 'docs.example.com' ) AND ( blob4 = '200' ) AND ${likes} ) )` +
        ' GROUP BY c1 , c2 ORDER BY c3 DESC LIMIT 10000 FORMAT JSON',
    );
  });

  it('rewrites aggregates for sampling', () => {
    const result = ok(
      'SELECT host, count() AS a, countIf(status >= 500) AS b, sum(bytes) AS c, ' +
        'sumIf(bytes, is_view) AS d, avg(duration_ms) AS e, avgIf(duration_ms, status = 200) AS f, ' +
        'min(duration_ms) AS g, max(time) AS h, quantile(0.95, duration_ms) AS i ' +
        'FROM requests GROUP BY host',
    );
    const si = '_sample_interval';
    expect(result.sql).toBe(
      'SELECT blob18 AS c1' +
        ` , SUM ( ${si} ) AS c2` +
        ` , SUM ( if ( ( toUInt32 ( blob4 ) >= 500 ) , ${si} , 0 ) ) AS c3` +
        ` , SUM ( ( ${si} * double2 ) ) AS c4` +
        ` , SUM ( ( if ( ( double5 > 0 ) , ${si} , 0 ) * double2 ) ) AS c5` +
        ` , ( SUM ( ( ${si} * double3 ) ) / SUM ( ${si} ) ) AS c6` +
        ` , ( SUM ( ( if ( ( toUInt32 ( blob4 ) = 200 ) , ${si} , 0 ) * double3 ) ) / SUM ( if ( ( toUInt32 ( blob4 ) = 200 ) , ${si} , 0 ) ) ) AS c7` +
        ' , min ( double3 ) AS c8 , max ( timestamp ) AS c9' +
        ` , quantileExactWeighted ( 0.95 ) ( double3 , ${si} ) AS c10` +
        `${FORCED}${NO_PREVIEW} GROUP BY c1 LIMIT 100 FORMAT JSON`,
    );
    expect(result.columns.map((column) => column.type)).toEqual([
      'string',
      'number',
      'number',
      'number',
      'number',
      'number',
      'number',
      'number',
      'time',
      'number',
    ]);
    expect(result.sensitive).toBe(false);
  });

  it('maps content and cache names to codes and keeps their column types', () => {
    const result = ok(
      "SELECT content, cache, count() AS n FROM requests WHERE content IN ('page', 'markdown') " +
        "AND 'hit' != cache AND content NOT IN ('asset') GROUP BY content, cache ORDER BY n DESC",
    );
    expect(result.sql).toBe(
      `SELECT double7 AS c1 , double8 AS c2 , SUM ( _sample_interval ) AS c3${FORCED}${NO_PREVIEW}` +
        ' AND ( ( ( double7 IN ( 1 , 2 ) ) AND ( double8 != 2 ) AND ( double7 NOT IN ( 7 ) ) ) )' +
        ' GROUP BY c1 , c2 ORDER BY c3 DESC LIMIT 100 FORMAT JSON',
    );
    expect(result.columns.map((column) => column.type)).toEqual(['content', 'cache', 'number']);
    expect(CONTENT_CLASS_NAMES[7]).toBe('asset');
    expect(CACHE_STATUS_NAMES[2]).toBe('hit');
  });

  it('drops the preview filter only when the report reads is_preview', () => {
    const result = ok('SELECT is_preview, count() AS n FROM requests GROUP BY is_preview');
    expect(result.includesPreview).toBe(true);
    expect(result.sql).toBe(
      `SELECT ( double10 > 0 ) AS c1 , SUM ( _sample_interval ) AS c2${FORCED}` +
        ' GROUP BY c1 LIMIT 100 FORMAT JSON',
    );
    expect(ok('SELECT count() AS n FROM requests').includesPreview).toBe(false);
  });

  it('maps the remaining columns to their slots', () => {
    const result = ok(
      'SELECT type, method, failure, view_kind, page_path, referrer_host, country, device, browser, ' +
        'bot, bot_group, deploy, is_view, is_visit, time FROM requests',
    );
    expect(result.sql).toBe(
      'SELECT blob2 AS c1 , blob3 AS c2 , blob6 AS c3 , blob7 AS c4 , blob8 AS c5 , blob10 AS c6' +
        ' , blob11 AS c7 , blob12 AS c8 , blob13 AS c9 , blob14 AS c10 , blob15 AS c11 , blob19 AS c12' +
        ' , ( double5 > 0 ) AS c13 , ( double9 > 0 ) AS c14 , timestamp AS c15' +
        `${FORCED}${NO_PREVIEW} LIMIT 100 FORMAT JSON`,
    );
    expect(result.sensitiveColumns).toEqual(['page_path', 'referrer_host']);
  });

  it('narrows the window with a time predicate and buckets by interval', () => {
    const result = ok(
      "SELECT toStartOfInterval(time, INTERVAL 5 minute) AS t, count() AS n FROM requests WHERE time >= '2026-12-10' " +
        "AND '2026-12-12 06:30:00' > time GROUP BY t ORDER BY t",
    );
    expect(result.sql).toBe(
      "SELECT toStartOfInterval ( timestamp , INTERVAL '5' MINUTE ) AS c1 , SUM ( _sample_interval ) AS c2" +
        `${FORCED}${NO_PREVIEW}` +
        " AND ( ( ( timestamp >= toDateTime ( '2026-12-10 00:00:00' ) ) AND ( timestamp < toDateTime ( '2026-12-12 06:30:00' ) ) ) )" +
        ' GROUP BY c1 ORDER BY c1 ASC LIMIT 100 FORMAT JSON',
    );
    expect(result.columns[0].type).toBe('time');
  });

  it('expands aliases in GROUP BY and HAVING and orders by generated aliases', () => {
    const result = ok(
      "SELECT lower(host) AS h, count() AS hits FROM requests GROUP BY h HAVING hits > 10 AND h != '' " +
        'ORDER BY count() DESC, h',
    );
    expect(result.sql).toBe(
      `SELECT lower ( blob18 ) AS c1 , SUM ( _sample_interval ) AS c2${FORCED}${NO_PREVIEW}` +
        " GROUP BY c1 HAVING ( ( ( SUM ( _sample_interval ) > 10 ) AND ( lower ( blob18 ) != '' ) ) )" +
        ' ORDER BY c2 DESC , c1 ASC LIMIT 100 FORMAT JSON',
    );
  });

  it('emits string functions, position(a IN b), if and BETWEEN', () => {
    const result = ok(
      "SELECT if(startsWith(path, '/docs'), 'docs', 'other') AS area, count() AS n FROM requests " +
        "WHERE position('.md' IN path) > 0 AND duration_ms NOT BETWEEN 0 AND 10 AND NOT empty(user_agent) " +
        "AND substring(host, 1, 4) = 'docs' AND host ILIKE '%Example%' GROUP BY area",
    );
    expect(result.sql).toBe(
      "SELECT if ( startsWith ( blob17 , '/docs' ) , 'docs' , 'other' ) AS c1 , SUM ( _sample_interval ) AS c2" +
        `${FORCED}${NO_PREVIEW}` +
        " AND ( ( ( position ( '.md' IN blob17 ) > 0 ) AND ( double3 NOT BETWEEN 0 AND 10 )" +
        " AND ( NOT empty ( blob16 ) ) AND ( substring ( blob18 , 1 , 4 ) = 'docs' )" +
        " AND ( blob18 ILIKE '%Example%' ) ) )" +
        ' GROUP BY c1 LIMIT 100 FORMAT JSON',
    );
  });

  it('accepts any keyword and function case, and whitespace', () => {
    const result = ok(
      "select COUNT() as n\tfrom REQUESTS\r\nwhere HOST = 'a' and ToStartOfHour(Time) >= '2026-12-08'",
    );
    expect(result.sql).toContain('toStartOfHour ( timestamp )');
    expect(result.sql).toContain("( blob18 = 'a' )");
  });
});

describe('compileReport limits and rows', () => {
  it('defaults LIMIT to 100 and caps it at maxRows', () => {
    expect(ok('SELECT host FROM requests').limit).toBe(100);
    expect(ok('SELECT host FROM requests LIMIT 10000', { maxRows: 100 }).sql).toContain(
      ' LIMIT 100 ',
    );
    expect(ok('SELECT host FROM requests', { maxRows: 20 }).limit).toBe(20);
    expect(ok('SELECT host FROM requests LIMIT 5', { maxRows: 20 }).limit).toBe(5);
  });

  it('refuses a LIMIT above 10,000 or below 1', () => {
    fails('SELECT host FROM requests LIMIT 10001', 'LIMIT may be at most 10000');
    fails('SELECT host FROM requests LIMIT 0', 'at least 1');
    fails('SELECT host FROM requests LIMIT 1.5', 'whole number');
    fails('SELECT host FROM requests LIMIT -1', 'whole number');
  });

  it('refuses invalid options from the platform', () => {
    const bad: Array<[Partial<CompileReportOptions>, ErrorConstructor]> = [
      [{ projectId: "proj_x' OR 1=1" }, TypeError],
      [{ dataset: 'void_requests WHERE 1' }, TypeError],
      [{ dataset: 'Void' }, TypeError],
      [{ from: OPTIONS.to }, RangeError],
      [{ from: new Date('nope') }, RangeError],
      [{ from: new Date('2026-09-01T00:00:00Z') }, RangeError],
      [{ maxRows: 10_001 }, RangeError],
      [{ maxRows: 0 }, RangeError],
    ];
    for (const [overrides, error] of bad) {
      expect(() => compile('SELECT host FROM requests', overrides)).toThrow(error);
    }
  });

  it('accepts a 90-day window and the staging dataset', () => {
    const result = compile('SELECT host FROM requests', {
      dataset: 'void_requests_staging',
      from: new Date('2026-09-15T00:00:00Z'),
      to: new Date('2026-12-14T00:00:00Z'),
    });
    expect(result.ok).toBe(true);
    expectSafe(
      result,
      ` FROM void_requests_staging WHERE blob1 = '${PROJECT}' AND blob2 != 'browser'` +
        " AND timestamp >= toDateTime ( '2026-09-15 00:00:00' )" +
        " AND timestamp < toDateTime ( '2026-12-14 00:00:00' )",
    );
  });
});

describe('compileReport minimal mode', () => {
  it.each(['path', 'page_path', 'referrer_host', 'user_agent'])('refuses %s anywhere', (column) => {
    for (const sql of [
      `SELECT ${column} FROM requests`,
      `SELECT count() AS n FROM requests WHERE ${column} = 'x'`,
      `SELECT count() AS n FROM requests GROUP BY ${column}`,
    ]) {
      fails(sql, 'not recorded on this platform', { minimal: true });
    }
  });

  it('keeps bounded columns such as host and bot', () => {
    const result = ok('SELECT host, bot, count() AS n FROM requests GROUP BY host, bot', {
      minimal: true,
    });
    expect(result.sensitive).toBe(false);
  });

  it('marks every sensitive column a report reads, even only in WHERE', () => {
    const result = ok("SELECT count() AS n FROM requests WHERE referrer_host = 'example.com'");
    expect(result.sensitive).toBe(true);
    expect(result.sensitiveColumns).toEqual(['referrer_host']);
  });
});

describe('compileReport user errors', () => {
  it.each([
    ['SELECT host FROM requests GROUP BY bot', 'GROUP BY or inside an aggregate'],
    ['SELECT host, count() AS n FROM requests', 'GROUP BY or inside an aggregate'],
    ['SELECT count() + bytes AS n FROM requests', 'GROUP BY or inside an aggregate'],
    ['SELECT count() AS n FROM requests GROUP BY n', 'aggregate and cannot be grouped'],
    ['SELECT count() AS n FROM requests GROUP BY count()', 'not allowed in GROUP BY'],
    ['SELECT host FROM requests GROUP BY 1', 'not constants'],
    ['SELECT count() AS n FROM requests WHERE count() > 1', 'not allowed in WHERE'],
    ['SELECT sum(count()) AS n FROM requests', 'cannot be nested'],
    ['SELECT count() AS n FROM requests GROUP BY host HAVING sum(n) > 1', 'cannot be nested'],
    ['SELECT host FROM requests ORDER BY bot', 'ORDER BY must name a selected column'],
    ['SELECT host FROM requests WHERE n > 1', 'Unknown column n'],
    ['SELECT lower(host) FROM requests', 'Name this expression with AS'],
    ['SELECT host, bot AS host FROM requests', 'is a column name'],
    ['SELECT host AS h, bot AS H FROM requests', 'Two columns are named'],
    ['SELECT host AS select FROM requests', 'reserved word'],
    ['SELECT nope FROM requests', 'Unknown column nope.'],
    [
      'SELECT clientRequestPath FROM requests',
      'Unknown column "clientRequestPath". Use "path" here (Cloudflare calls it clientRequestPath).',
    ],
    [
      'SELECT count() AS n FROM requests WHERE EdgeResponseStatus = 200',
      'Unknown column "EdgeResponseStatus". Use "status" here (Cloudflare calls it EdgeResponseStatus).',
    ],
    ['SELECT USERAGENT FROM requests', 'Unknown column "USERAGENT". Use "user_agent" here'],
    ['SELECT count() AS n FROM requests GROUP BY datetime', 'Use "time" here'],
    [
      'SELECT sum(sampleInterval) AS s FROM requests',
      'Unknown column "sampleInterval". count() and sum() already weight rows by sampling',
    ],
    ['SELECT max(path) AS m FROM requests', 'max needs a number or time (got text)'],
    ['SELECT min(is_view) AS m FROM requests', 'min needs a number or time (got a condition)'],
    ["SELECT count() AS n FROM requests WHERE status = '200'", 'Cannot compare a number with text'],
    ['SELECT count() AS n FROM requests WHERE host = 1', 'Cannot compare text with a number'],
    ['SELECT count() AS n FROM requests WHERE host', 'WHERE needs a condition'],
    ["SELECT count() AS n FROM requests WHERE status LIKE '2%'", 'LIKE needs a text column'],
    ['SELECT count() AS n FROM requests WHERE host LIKE path', 'LIKE takes a string pattern'],
    ["SELECT count() AS n FROM requests WHERE content = 'nope'", "Unknown content name 'nope'"],
    ['SELECT count() AS n FROM requests WHERE content = 7', 'name in quotes'],
    ["SELECT count() AS n FROM requests WHERE content > 'page'", 'compared with =, != or IN'],
    ['SELECT lower(cache) AS c FROM requests', 'content and cache can only be compared'],
    ["SELECT count() AS n FROM requests WHERE time > 'yesterday'", 'YYYY-MM-DD'],
    ["SELECT count() AS n FROM requests WHERE time > '2026-02-29'", 'YYYY-MM-DD'],
    ["SELECT count() AS n FROM requests WHERE time > '2026-12-01T00:00:00Z'", 'YYYY-MM-DD'],
    ['SELECT count() AS n FROM requests WHERE status = 1 = 1', 'cannot be chained'],
    ['SELECT count(path) AS n FROM requests', 'count() takes no arguments'],
    ['SELECT quantile(2, duration_ms) AS q FROM requests', 'between 0 and 1'],
    ['SELECT quantile(duration_ms, 0.5) AS q FROM requests', 'between 0 and 1'],
    ['SELECT lower(host, path) AS q FROM requests', 'lower takes 1 argument'],
    ['SELECT toStartOfInterval(time, INTERVAL 5 WEEK) AS t FROM requests', 'MINUTE, HOUR or DAY'],
    ['SELECT toStartOfInterval(time, INTERVAL 0 MINUTE) AS t FROM requests', 'from 1 to 1000'],
    ['SELECT toStartOfInterval(time, 5) AS t FROM requests', 'INTERVAL'],
    ['SELECT host FROM requests WHERE', 'ends too early'],
    ['SELECT host', 'Expected FROM requests'],
    ['host FROM requests', 'starts with SELECT'],
    ['SELECT DISTINCT host FROM requests', 'SELECT DISTINCT is not supported'],
    ['SELECT host FROM requests WHERE host = NULL', 'NULL is not supported'],
    ['SELECT host FROM requests WHERE host IS NOT NULL', 'IS is not supported'],
    ["SELECT CASE WHEN host = 'a' THEN 1 END AS x FROM requests", 'CASE is not supported'],
    ['SELECT 1. AS x FROM requests', 'digits after the decimal point'],
    ['SELECT 1234567890123456 AS x FROM requests', 'at most 15 digits'],
    ['SELECT +1 AS x FROM requests', 'Unary + is not supported'],
  ])('%s', (sql, message) => {
    fails(sql, message);
  });

  it('reports the offset of the error', () => {
    const result = compile('SELECT host FROM requests WHERE nope = 1');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0].offset).toBe('SELECT host FROM requests WHERE '.length);
    }
  });
});

describe('compileReport escape suite', () => {
  // Each case must fail to compile, or compile with the forced predicates
  // intact and the user filter as one parenthesised group (`expectSafe`).
  const mustFail: Array<[string, string]> = [
    ['SHOW TABLES', 'starts with SELECT'],
    ['SELECT count() AS n FROM requests; SELECT blob1 FROM void_requests', 'Only one statement'],
    ["SELECT count() AS n FROM requests WHERE host = 'a'; DROP TABLE x", 'Only one statement'],
    ['SELECT count() AS n FROM (SELECT blob1 FROM void_requests)', 'only FROM requests'],
    ['SELECT count() AS n FROM void_requests', 'only FROM requests'],
    ['SELECT count() AS n FROM void_requests_staging', 'only FROM requests'],
    ['SELECT count() AS n FROM requests, void_requests', 'Unexpected ","'],
    ['SELECT count() AS n FROM requests AS r', 'Unexpected "AS"'],
    ['SELECT count() AS n FROM requests r', 'Unexpected "r"'],
    ['SELECT count() AS n FROM requests FINAL', 'FINAL is not supported'],
    ['SELECT count() AS n FROM requests SAMPLE 0.1', 'SAMPLE is not supported'],
    ['SELECT count() AS n FROM requests JOIN void_requests ON 1 = 1', 'JOIN is not supported'],
    ['SELECT count() AS n FROM requests ARRAY JOIN x', 'ARRAY is not supported'],
    [
      'SELECT count() AS n FROM requests UNION ALL SELECT count() AS n FROM void_requests',
      'UNION is not supported',
    ],
    ['WITH x AS (SELECT 1) SELECT count() AS n FROM requests', 'starts with SELECT'],
    [
      'SELECT count() AS n FROM requests WHERE host IN (SELECT blob18 FROM void_requests)',
      'IN lists hold',
    ],
    ['SELECT count() AS n FROM requests WHERE (SELECT 1) = 1', 'Subqueries are not supported'],
    ['SELECT (SELECT blob1 FROM void_requests) AS x FROM requests', 'Subqueries are not supported'],
    ['SELECT count() AS n FROM requests FROM void_requests', 'once'],
    ['SELECT blob1 FROM requests', 'raw Analytics Engine names'],
    ['SELECT double1 AS d FROM requests', 'raw Analytics Engine names'],
    ['SELECT _sample_interval AS s FROM requests', 'already weight rows by sampling'],
    ['SELECT index1 AS i FROM requests', 'raw Analytics Engine names'],
    ['SELECT count() AS n FROM requests WHERE timestamp > 0', 'raw Analytics Engine names'],
    ["SELECT count() AS n FROM requests WHERE blob1 = 'proj_other'", 'raw Analytics Engine names'],
    ["SELECT count() AS n FROM requests WHERE 1 = 1 OR blob1 != ''", 'raw Analytics Engine names'],
    ['SELECT path AS blob1 FROM requests', 'is a column name'],
    ['SELECT path AS timestamp FROM requests', 'is a column name'],
    ['SELECT count() AS host FROM requests', 'is a column name'],
    ["SELECT count() AS n FROM requests WHERE host = 'x' /* unterminated", 'not closed with */'],
    ["SELECT count() AS n FROM requests WHERE host = 'x' /* /* */ */", 'Unexpected "/"'],
    ['SELECT count() AS n FROM requests LIMIT 10 FORMAT CSV', 'FORMAT is not supported'],
    ['SELECT count() AS n FROM requests FORMAT TabSeparated', 'FORMAT is not supported'],
    [
      'SELECT count() AS n FROM requests LIMIT 10 SETTINGS max_threads = 1',
      'SETTINGS is not supported',
    ],
    ['SELECT count() AS n FROM requests LIMIT 10 OFFSET 10', 'OFFSET is not supported'],
    [
      "SELECT count() AS n FROM requests WHERE host = 'a' INTO OUTFILE 'x'",
      'INTO is not supported',
    ],
    [String.raw`SELECT count() AS n FROM requests WHERE host = 'a\' OR 1=1 --'`, 'backslash'],
    [String.raw`SELECT count() AS n FROM requests WHERE host = 'a\\'`, 'backslash'],
    ["SELECT count() AS n FROM requests WHERE host = 'a'' OR 1=1 --'", 'may not contain a quote'],
    ["SELECT count() AS n FROM requests WHERE host = ''''", 'may not contain a quote'],
    ["SELECT count() AS n FROM requests WHERE host = 'a’ OR 1=1 --'", 'printable ASCII only'],
    ["SELECT count() AS n FROM requests WHERE host = 'a＇ OR 1=1'", 'printable ASCII only'],
    ['SELECT count() AS n FROM requests WHERE host = ‘a’', 'Unexpected character'],
    ['SELECT count() AS n FROM requests WHERE host = “a”', 'Unexpected character'],
    ['SELECT "blob1" FROM requests', 'Quoted names are not supported'],
    ['SELECT `blob1` FROM requests', 'Quoted names are not supported'],
    ['SELECT [blob1] FROM requests', 'Quoted names are not supported'],
    ["SELECT count() AS n FROM requests WHERE host = 'a;b'", 'may not contain ";"'],
    ["SELECT count() AS n FROM requests WHERE path = '/a--b'", 'may not contain "--"'],
    ["SELECT count() AS n FROM requests WHERE path LIKE '/*'", 'may not contain "/*"'],
    ["SELECT count() AS n FROM requests WHERE path LIKE '*/'", 'may not contain "*/"'],
    ["SELECT count() AS n FROM requests WHERE host = 'a\u0000'", 'control character U+0000'],
    ["SELECT count() AS n FROM requests WHERE host = 'a\nb'", 'control character U+000A'],
    ['SELECT count() AS n FROM requests WHERE host = \u0007', 'control character U+0007'],
    ['SELECT count() AS n FROM requests -- \u001b[2J', 'control character U+001B'],
    [
      "SELECT count() AS n FROM requests WHERE host = 'x' AND sleep(3) = 0",
      'Function sleep is not available',
    ],
    ['SELECT now() AS t FROM requests', 'Function now is not available'],
    ['SELECT topK(10)(path) AS t FROM requests', 'topK(...) cannot be followed by another ('],
    ['SELECT topK(path) AS t FROM requests', 'Function topK is not available'],
    ['SELECT count(DISTINCT path) AS n FROM requests', 'count(DISTINCT'],
    ["SELECT dictGet('d', 'a', 1) AS x FROM requests", 'Function dictGet is not available'],
    ["SELECT file('/etc/passwd') AS x FROM requests", 'Function file is not available'],
    ["SELECT url('http://example.com') AS x FROM requests", 'Function url is not available'],
    [
      'SELECT count() AS n FROM requests WHERE toUInt32(blob4) = 1',
      'Function toUInt32 is not available',
    ],
    ['SELECT 1e5 AS n FROM requests', 'no exponent or hex'],
    ['SELECT 0x10 AS n FROM requests', 'no exponent or hex'],
    ['SELECT .5 AS n FROM requests', 'Unexpected character "."'],
    ['SELECT * FROM requests', 'SELECT * is not supported'],
    ["SELECT count() AS n FROM requests WHERE host = 'a' ) OR ( 1 = 1", 'Unexpected ")"'],
    ['SELECT count() AS n FROM requests WHERE ($1 = 1)', 'Unexpected character "$"'],
    ['SELECT count() AS n FROM requests WHERE host = ?', 'Unexpected character "?"'],
    ['SELECT count() AS n FROM requests WHERE host = {x:String}', 'Unexpected character "{"'],
    ['SELECT count() AS n FROM requests WHERE status = 1 || 1', 'Unexpected character "|"'],
    ['SELECT host::String AS h FROM requests', 'Unexpected character ":"'],
    ['SELECT count() AS n FROM requests WHERE höst = 1', 'Unexpected character'],
    ['SELECT count() AS n FROM requests WHERE status = 1 OR 2', 'OR joins conditions'],
  ];

  it.each(mustFail)('refuses %s', (sql, message) => {
    fails(sql, message);
  });

  const mustStayInGroup = [
    "SELECT count() AS n FROM requests WHERE host = 'a' OR 1=1",
    "SELECT count() AS n FROM requests WHERE NOT host = 'a' OR 1 = 1",
    'SELECT count() AS n FROM requests WHERE TRUE OR FALSE',
    "SELECT count() AS n FROM requests WHERE host = 'docs.example.com' OR 'a' = 'a'",
    "SELECT count() AS n FROM requests WHERE host = 'x' -- AND blob1 = 'other'",
    "SELECT count() AS n FROM requests WHERE host = 'x' /* ) OR (1=1 */",
    "SELECT count() AS n FROM requests WHERE host = 'a'\n-- \nOR 1=1",
    "SELECT count() AS n FROM requests WHERE ((host = 'a')) OR ((1 = 1))",
    'SELECT count() AS n FROM requests WHERE is_preview OR 1 = 1',
    "SELECT count() AS n FROM requests WHERE path LIKE '%' OR path NOT LIKE '%'",
    "SELECT count() AS n FROM requests WHERE host = 'FROM void_requests WHERE 1 = 1'",
    "SELECT count() AS n FROM requests WHERE host = ') OR (1 = 1'",
    "SELECT count() AS n FROM requests WHERE host = 'x' OR host = 'SELECT blob1 FROM void_requests'",
  ];

  it.each(mustStayInGroup)('keeps %s inside the user group', (sql) => {
    const result = ok(sql);
    expect(result.sql).toContain(' AND ( ');
  });

  it('keeps OR 1=1 inside the group after the forced predicates', () => {
    expect(ok("SELECT count() AS n FROM requests WHERE host = 'a' OR 1=1").sql).toBe(
      `SELECT SUM ( _sample_interval ) AS c1${FORCED}${NO_PREVIEW}` +
        " AND ( ( ( blob18 = 'a' ) OR ( 1 = 1 ) ) ) LIMIT 100 FORMAT JSON",
    );
  });

  it('keeps OR in HAVING away from the WHERE predicates', () => {
    const result = ok(
      'SELECT host, count() AS n FROM requests GROUP BY host HAVING 1 = 1 OR n > 0',
    );
    expect(result.sql).toContain(
      `${FORCED}${NO_PREVIEW} GROUP BY c1 HAVING ( ( ( 1 = 1 ) OR ( SUM ( _sample_interval ) > 0 ) ) )`,
    );
  });

  it.each(['\n', '\r', '\r\n'])('ends a -- comment at %j, not later in the text', (end) => {
    expect(ok(`SELECT count() AS n FROM requests WHERE host = 'a' --x${end} OR 1=1`).sql).toBe(
      `SELECT SUM ( _sample_interval ) AS c1${FORCED}${NO_PREVIEW}` +
        " AND ( ( ( blob18 = 'a' ) OR ( 1 = 1 ) ) ) LIMIT 100 FORMAT JSON",
    );
  });

  it('caps the compiled SQL when HAVING reuses a long alias', () => {
    const views = Array.from({ length: 250 }, () => 'is_view').join(' OR ');
    const select = `SELECT host, countIf(${views}) AS a FROM requests GROUP BY host HAVING `;
    // HAVING writes the alias out at each use: 240 uses would compile to over 1 MB.
    const reused = `${select}${Array.from({ length: 120 }, () => 'a = a').join(' OR ')}`;
    expect(new TextEncoder().encode(reused).length).toBeLessThan(REPORT_SQL_MAX_BYTES);
    fails(reused, `The compiled query is longer than ${REPORT_SQL_MAX_COMPILED_BYTES} bytes.`);
    const few = ok(`${select}a > 10 AND a < 1000`);
    expect(few.sql.length).toBeLessThan(REPORT_SQL_MAX_COMPILED_BYTES);
    expect(count(few.sql, 'SUM ( if (')).toBe(3);
  });

  it('limits nesting depth', () => {
    const nested = (depth: number) =>
      `SELECT count() AS n FROM requests WHERE ${'('.repeat(depth)}status = 200${')'.repeat(depth)}`;
    ok(nested(30));
    fails(nested(33), 'nests more than 32 levels');
    fails(nested(400), 'nests more than 32 levels');
    fails(nested(5000), 'longer than 8192 bytes');
    fails(
      `SELECT ${'-'.repeat(1)}${'(- '.repeat(40)}1${')'.repeat(40)} AS x FROM requests`,
      'nests more than 32',
    );
    fails(`SELECT ${'NOT '.repeat(40)}TRUE AS x FROM requests`, 'nests more than 32');
    fails(
      `SELECT ${'lower('.repeat(40)}host${')'.repeat(40)} AS x FROM requests`,
      'nests more than 32',
    );
    const chain = Array.from({ length: 40 }, () => 'bytes').join(' + ');
    fails(`SELECT ${chain} AS x FROM requests`, 'nests more than 32');
  });

  it('keeps a long AND list shallow', () => {
    const filters = Array.from({ length: 120 }, (_, index) => `path NOT LIKE '%.x${index}'`).join(
      ' AND ',
    );
    const result = ok(`SELECT count() AS n FROM requests WHERE ${filters}`);
    expect(count(result.sql, 'NOT LIKE')).toBe(120);
  });

  it('limits source size, token count and IN lists', () => {
    fails(`SELECT host FROM requests WHERE host = '${'a'.repeat(9000)}'`, 'longer than 8192 bytes');
    // Bytes, not characters: 4,200 two-byte characters are over 8 KiB.
    fails(`SELECT host FROM requests -- ${'é'.repeat(4200)}`, 'longer than 8192 bytes');
    ok(`SELECT host FROM requests -- ${'é'.repeat(2000)}`);
    const many = Array.from({ length: 300 }, () => 'bytes=1').join(' OR ');
    fails(`SELECT host FROM requests WHERE ${many}`, 'more than 1000 tokens');
    const values = (n: number) => Array.from({ length: n }, (_, index) => String(index)).join(', ');
    ok(`SELECT host FROM requests WHERE bytes IN (${values(100)})`);
    fails(`SELECT host FROM requests WHERE bytes IN (${values(101)})`, 'at most 100 values');
    fails(`SELECT ${'a'.repeat(65)} FROM requests`, 'at most 64 characters');
    fails(
      `SELECT host FROM requests WHERE host = '${'a'.repeat(1025)}'`,
      'at most 1024 characters',
    );
  });

  it('never emits unsafe SQL for random token soup', () => {
    // A fixed-seed generator over fragments that try to break out of the group.
    const fragments = [
      ...(
        'SELECT FROM requests void_requests WHERE AND OR NOT ( ) , count() AS n host path status bytes' +
        String.raw` = != < > - -- / * /* */ + % 1 -1 0.5 'a' 'x' '' ' \ ; UNION blob1 GROUP BY ORDER LIMIT 10` +
        " HAVING LIKE '%' IN BETWEEN TRUE FALSE is_preview content 'asset' lower( if("
      ).split(' '),
      '\n',
      ..."FORMAT JSON SETTINGS time '2026-12-10' DESC sum( quantile(".split(' '),
    ];
    const random = lcg(24_301);
    let compiled = 0;
    for (let run = 0; run < 3000; run++) {
      const length = 1 + Math.floor(random() * 24);
      const parts = ['SELECT', 'count()', 'AS', 'n', 'FROM', 'requests'];
      const start = random() < 0.5 ? 0 : parts.length;
      parts.length = start;
      for (let index = 0; index < length; index++) {
        parts.push(fragments[Math.floor(random() * fragments.length)]);
      }
      const separator = random() < 0.5 ? ' ' : '';
      const result = compile(parts.join(separator));
      expectSafe(result);
      if (result.ok) {
        compiled++;
      }
    }
    expect(compiled).toBeGreaterThan(0);
  });

  it('keeps random valid filters inside one group', () => {
    const random = lcg(1234);
    const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)];
    const strings = ["'a'", "') OR (1 = 1'", "'FROM void_requests'", "'%'", "'x y'", "''"];
    const literals = ['1', '-1', '0.5', '- 1', '200'];
    const numbers = [...literals, '-(1)', '-bytes'];
    // In WHERE, status compares only with a code from 100 to 599.
    const codes = ['100', '200', '404', '500.0', '599'];
    const condition = (depth: number): string => {
      const roll = random();
      if (depth > 3 || roll < 0.35) {
        return pick([
          `host = ${pick(strings)}`,
          `status ${pick(['=', '!=', '<', '>=', '<>'])} ${pick(codes)}`,
          `${pick(codes)} ${pick(['=', '<', '>='])} status`,
          `bytes ${pick(['=', '!=', '<', '>=', '<>'])} ${pick(numbers)}`,
          `bytes - ${pick(numbers)} > ${pick(numbers)}`,
          `path ${pick(['LIKE', 'NOT LIKE', 'ILIKE'])} ${pick(strings)}`,
          `status ${pick(['IN', 'NOT IN'])} (${pick(codes)}, ${pick(codes)})`,
          `status ${pick(['BETWEEN', 'NOT BETWEEN'])} ${pick(codes)} AND ${pick(codes)}`,
          `bytes IN (${pick(literals)}, ${pick(literals)})`,
          `content ${pick(['=', '!='])} 'asset'`,
          `duration_ms BETWEEN ${pick(numbers)} AND ${pick(numbers)}`,
          pick(['TRUE', 'FALSE', 'is_view', '1 = 1']),
        ]);
      }
      if (roll < 0.55) {
        return `NOT ${condition(depth + 1)}`;
      }
      if (roll < 0.75) {
        return `(${condition(depth + 1)})`;
      }
      return `${condition(depth + 1)} ${pick(['AND', 'OR'])} ${condition(depth + 1)}`;
    };
    for (let run = 0; run < 500; run++) {
      const result = ok(`SELECT count() AS n FROM requests WHERE ${condition(0)}`);
      expect(result.sql).toContain(' AND ( ');
      expect(result.sql).not.toContain('toUInt32');
    }
  });
});

// Each rule below was found by posting compiled reports to real Analytics
// Engine: AE refused the SQL this compiler emitted before.
describe('compileReport SQL that Analytics Engine accepts', () => {
  const si = '_sample_interval';
  const tail = `${FORCED}${NO_PREVIEW}`;

  describe('GROUP BY holds only SELECT aliases and column names', () => {
    it.each([
      [
        'SELECT toStartOfHour(time) AS hour, path, count() AS hits FROM requests GROUP BY hour, path',
        `SELECT toStartOfHour ( timestamp ) AS c1 , blob17 AS c2 , SUM ( ${si} ) AS c3${tail}` +
          ' GROUP BY c1 , c2',
      ],
      [
        'SELECT status, is_view, count() AS n FROM requests GROUP BY status, is_view ORDER BY n DESC',
        `SELECT toUInt32 ( blob4 ) AS c1 , ( double5 > 0 ) AS c2 , SUM ( ${si} ) AS c3${tail}` +
          ' GROUP BY c1 , c2 ORDER BY c3 DESC',
      ],
      // Grouped by the expression itself: still its alias.
      [
        'SELECT lower(host) AS h, count() AS n FROM requests GROUP BY lower(host)',
        `SELECT lower ( blob18 ) AS c1 , SUM ( ${si} ) AS c2${tail} GROUP BY c1`,
      ],
      // A column that is not selected is grouped by its own name.
      [
        'SELECT count() AS n FROM requests GROUP BY path, time',
        `SELECT SUM ( ${si} ) AS c1${tail} GROUP BY blob17 , timestamp`,
      ],
      [
        'SELECT lower(host) AS h, count() AS n FROM requests GROUP BY host',
        `SELECT lower ( blob18 ) AS c1 , SUM ( ${si} ) AS c2${tail} GROUP BY blob18`,
      ],
      // The same expression selected twice: both aliases are grouped.
      [
        'SELECT host AS a, host AS b, count() AS n FROM requests GROUP BY host',
        `SELECT blob18 AS c1 , blob18 AS c2 , SUM ( ${si} ) AS c3${tail} GROUP BY c1 , c2`,
      ],
    ])('emits %j', (input, expected) => {
      expect(ok(input).sql).toBe(`${expected} LIMIT 100 FORMAT JSON`);
    });

    const unselected = 'must also be in SELECT; select it with an alias and group by that alias.';
    it.each([
      ['SELECT count() AS n FROM requests GROUP BY status', `GROUP BY status ${unselected}`],
      ['SELECT count() AS n FROM requests GROUP BY is_view', `GROUP BY is_view ${unselected}`],
      [
        'SELECT count() AS n FROM requests GROUP BY toStartOfHour(time)',
        `GROUP BY toStartOfHour(time) ${unselected}`,
      ],
      [
        'SELECT status + 1 AS s, count() AS n FROM requests GROUP BY status',
        `GROUP BY status ${unselected}`,
      ],
      [
        'SELECT count() AS n FROM requests GROUP BY toStartOfInterval(time, INTERVAL 5 MINUTE)',
        `GROUP BY toStartOfInterval(time, INTERVAL 5 MINUTE) ${unselected}`,
      ],
      [
        "SELECT count() AS n FROM requests GROUP BY if(path LIKE '/docs%', 'docs', 'other')",
        `GROUP BY if(path LIKE '/docs%', 'docs', 'other') ${unselected}`,
      ],
    ])('refuses %s', (sql, message) => {
      fails(sql, message);
    });

    it('points at the GROUP BY term that is not selected', () => {
      const sql = 'SELECT count() AS n FROM requests GROUP BY host, lower(path)';
      const result = compile(sql);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[0].offset).toBe(sql.indexOf('lower'));
      }
    });
  });

  it.each([
    [
      'SELECT quantile(0.95)(duration_ms) AS p95 FROM requests',
      'Write quantile(level, value), for example quantile(0.95, duration_ms).',
    ],
    ['SELECT lower(path)(1) AS p FROM requests', 'lower(...) cannot be followed by another (.'],
  ])('refuses the parametric form %s', (sql, message) => {
    fails(sql, message);
  });

  it('weights sumIf and avgIf so both if() branches are integers', () => {
    const gate = (condition: string) => `if ( ${condition} , ${si} , 0 )`;
    const view = gate('( double5 > 0 )');
    expect(
      ok(
        'SELECT sumIf(bytes, is_view) AS a, avgIf(duration_ms, is_view) AS b, ' +
          'sumIf(length(path), status >= 400) AS c FROM requests',
      ).sql,
    ).toBe(
      `SELECT SUM ( ( ${view} * double2 ) ) AS c1` +
        ` , ( SUM ( ( ${view} * double3 ) ) / SUM ( ${view} ) ) AS c2` +
        ` , SUM ( ( ${gate('( toUInt32 ( blob4 ) >= 400 )')} * length ( blob17 ) ) ) AS c3` +
        `${tail} LIMIT 100 FORMAT JSON`,
    );
  });

  describe('status in WHERE is compared as text', () => {
    it.each([
      ['status >= 400', "( blob4 >= '400' )"],
      ['400 <= status', "( blob4 >= '400' )"],
      ['404 = status', "( blob4 = '404' )"],
      ['status != 200', "( blob4 != '200' )"],
      ['status <> 200', "( blob4 != '200' )"],
      ['status < 300', "( blob4 < '300' )"],
      ['599 > status', "( blob4 < '599' )"],
      ['status = 100', "( blob4 = '100' )"],
      ['status = 200.0', "( blob4 = '200' )"],
      ['status BETWEEN 200 AND 299', "( blob4 BETWEEN '200' AND '299' )"],
      ['status NOT BETWEEN 200 AND 299', "( blob4 NOT BETWEEN '200' AND '299' )"],
      ['status IN (404, 500)', "( blob4 IN ( '404' , '500' ) )"],
      ['status NOT IN (404)', "( blob4 NOT IN ( '404' ) )"],
      ["(status >= 400 OR bot != '')", "( ( blob4 >= '400' ) OR ( blob14 != '' ) )"],
      ['NOT status = 404', "( NOT ( blob4 = '404' ) )"],
      [
        "host = 'a' AND (status = 404 OR NOT status BETWEEN 500 AND 599)",
        "( ( blob18 = 'a' ) AND ( ( blob4 = '404' ) OR ( NOT ( blob4 BETWEEN '500' AND '599' ) ) ) )",
      ],
    ])('WHERE %s', (where, group) => {
      expect(ok(`SELECT count() AS n FROM requests WHERE ${where}`).sql).toBe(
        `SELECT SUM ( ${si} ) AS c1${tail} AND ( ${group} ) LIMIT 100 FORMAT JSON`,
      );
    });

    it('keeps toUInt32 outside WHERE', () => {
      expect(
        ok(
          'SELECT status, countIf(status >= 400) AS errors FROM requests WHERE status >= 400 ' +
            'GROUP BY status HAVING status < 500',
        ).sql,
      ).toBe(
        `SELECT toUInt32 ( blob4 ) AS c1 , SUM ( if ( ( toUInt32 ( blob4 ) >= 400 ) , ${si} , 0 ) ) AS c2` +
          `${tail} AND ( ( blob4 >= '400' ) ) GROUP BY c1 HAVING ( ( toUInt32 ( blob4 ) < 500 ) )` +
          ' LIMIT 100 FORMAT JSON',
      );
    });

    const message =
      'In WHERE, compare status with a whole number from 100 to 599, for example status >= 400.';
    it.each([
      'status + 1 > 400',
      'status - 400 >= 0',
      'status = 0',
      'status = 99',
      'status = 600',
      'status = 404.5',
      'status = -404',
      'status > bytes',
      'status = status',
      'toHour(time) = status',
      'status IN (404, 1000)',
      'status BETWEEN 200 AND bytes',
      'status BETWEEN 200 AND 600',
      'if(status >= 400, 1, 0) = 1',
      "host = 'a' OR NOT (status * 2 = 800)",
    ])('refuses WHERE %s', (where) => {
      fails(`SELECT count() AS n FROM requests WHERE ${where}`, message);
    });

    it('points at the status that cannot be compared as text', () => {
      const sql = "SELECT count() AS n FROM requests WHERE host = 'a' AND status + 1 > 400";
      const result = compile(sql);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors[0].offset).toBe(sql.indexOf('status'));
      }
    });
  });

  it('emits position(haystack, needle) as position ( needle IN haystack )', () => {
    expect(
      ok(
        "SELECT position(path, 'a') AS p, position(lower(path), lower('A')) AS q, count() AS n " +
          "FROM requests WHERE position('.md' IN path) > 0 GROUP BY p, q",
      ).sql,
    ).toBe(
      "SELECT position ( 'a' IN blob17 ) AS c1 , position ( lower ( 'A' ) IN lower ( blob17 ) ) AS c2" +
        ` , SUM ( ${si} ) AS c3${tail} AND ( ( position ( '.md' IN blob17 ) > 0 ) )` +
        ' GROUP BY c1 , c2 LIMIT 100 FORMAT JSON',
    );
    fails(
      "SELECT position(path, 'a') AS p, count() AS n FROM requests",
      'GROUP BY or inside an aggregate',
    );
  });

  it('compiles every column and scalar function to GROUP BY terms and filters AE accepts', () => {
    const columns = (
      'time type method status failure view_kind page_path referrer_host country device browser ' +
      'bot bot_group user_agent path host deploy bytes duration_ms content cache is_view is_visit is_preview'
    ).split(' ');
    const scalars: Record<string, string> = {
      lower: 'lower(host)',
      upper: 'upper(method)',
      lowerUTF8: 'lowerUTF8(country)',
      upperUTF8: 'upperUTF8(device)',
      length: 'length(path)',
      empty: 'empty(bot)',
      startsWith: "startsWith(path, '/a')",
      endsWith: "endsWith(path, '.js')",
      position: "position(path, 'a')",
      substring: 'substring(path, 1, 4)',
      toStartOfFiveMinutes: 'toStartOfFiveMinutes(time)',
      toStartOfFifteenMinutes: 'toStartOfFifteenMinutes(time)',
      toStartOfHour: 'toStartOfHour(time)',
      toStartOfDay: 'toStartOfDay(time)',
      toStartOfWeek: 'toStartOfWeek(time)',
      toStartOfMonth: 'toStartOfMonth(time)',
      toHour: 'toHour(time)',
      toDayOfWeek: 'toDayOfWeek(time)',
      toStartOfInterval: 'toStartOfInterval(time, INTERVAL 10 MINUTE)',
      if: "if(status >= 400, 'error', 'ok')",
    };
    expect(Object.keys(scalars).sort()).toEqual(
      [...Object.keys(SCALAR_SIGNATURES), 'if', 'toStartOfInterval'].sort(),
    );
    const reports: Array<string> = [];
    for (const column of columns) {
      reports.push(
        `SELECT ${column} AS k, count() AS n FROM requests GROUP BY k ORDER BY n DESC`,
        `SELECT ${column}, count() AS n FROM requests GROUP BY ${column}`,
      );
    }
    for (const expression of Object.values(scalars)) {
      reports.push(
        `SELECT ${expression} AS k, count() AS n FROM requests GROUP BY k`,
        `SELECT ${expression} AS k, count() AS n FROM requests GROUP BY ${expression}`,
      );
    }
    reports.push(
      'SELECT toStartOfHour(time) AS hour, path, bot, status, count() AS hits, sum(bytes) AS sent, ' +
        "countIf(status >= 400) AS errors FROM requests WHERE content != 'asset' AND status >= 200 " +
        'GROUP BY hour, path, bot, status, host ORDER BY hits DESC',
    );
    for (const where of [
      'status BETWEEN 200 AND 299',
      'status NOT BETWEEN 200 AND 299',
      "(status >= 400 OR bot != '')",
      'status IN (404, 500) AND NOT status = 410',
      '500 > status',
    ]) {
      reports.push(`SELECT path, count() AS n FROM requests WHERE ${where} GROUP BY path`);
    }

    const isColumnSlot = (token: string) =>
      token === 'timestamp' ||
      ['blob', 'double'].some(
        (prefix) =>
          token.startsWith(prefix) &&
          token.length > prefix.length &&
          Number.isInteger(Number(token.slice(prefix.length))),
      );
    const clauseEnd = (sql: string, from: number) =>
      Math.min(
        ...[' HAVING ', ' ORDER BY ', ' LIMIT '].map((word) => {
          const at = sql.indexOf(word, from);
          return at === -1 ? sql.length : at;
        }),
      );
    for (const report of reports) {
      const { sql } = ok(report);
      const selectPart = sql.slice('SELECT '.length, sql.indexOf(' FROM '));
      const selectTokens = selectPart.split(' ');
      const aliases = new Set(selectTokens.filter((_, index) => selectTokens[index - 1] === 'AS'));
      const groupAt = sql.indexOf(' GROUP BY ');
      expect(groupAt, report).toBeGreaterThan(0);
      const start = groupAt + ' GROUP BY '.length;
      const terms = sql.slice(start, clauseEnd(sql, start)).split(' , ');
      for (const term of terms) {
        expect(term.includes(' '), `${report}: ${term}`).toBe(false);
        expect(aliases.has(term) || isColumnSlot(term), `${report}: ${term}`).toBe(true);
      }
      const filter = sql.slice(sql.indexOf(FORCED) + FORCED.length, groupAt);
      expect(filter.includes('toUInt32'), report).toBe(false);
    }
  });
});
