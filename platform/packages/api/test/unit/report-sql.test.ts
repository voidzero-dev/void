import { describe, expect, it } from 'vite-plus/test';
import {
  CACHE_STATUS_NAMES,
  CONTENT_CLASS_NAMES,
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
  it('emits 1 - -1 with a parenthesised negative', () => {
    expect(ok('SELECT 1 - -1 AS x FROM requests').sql).toBe(
      `SELECT ( 1 - ( -1 ) ) AS c1${FORCED}${NO_PREVIEW} LIMIT 100 FORMAT JSON`,
    );
  });

  it('emits a / -1 with a parenthesised negative', () => {
    expect(ok('SELECT bytes / -1 AS x FROM requests').sql).toBe(
      `SELECT ( double2 / ( -1 ) ) AS c1${FORCED}${NO_PREVIEW} LIMIT 100 FORMAT JSON`,
    );
  });

  it('reads x--y as x and a dropped comment', () => {
    expect(ok('SELECT bytes--y\nFROM requests').sql).toBe(
      `SELECT double2 AS c1${FORCED}${NO_PREVIEW} LIMIT 100 FORMAT JSON`,
    );
    expect(ok('SELECT count() AS n FROM requests WHERE status = 200--1').sql).toBe(
      `SELECT SUM ( _sample_interval ) AS c1${FORCED}${NO_PREVIEW}` +
        ' AND ( ( toUInt32 ( blob4 ) = 200 ) ) LIMIT 100 FORMAT JSON',
    );
  });

  it('keeps x - -y spaced', () => {
    expect(ok('SELECT bytes - -1 AS x, -duration_ms AS y FROM requests').sql).toBe(
      `SELECT ( double2 - ( -1 ) ) AS c1 , ( - double3 ) AS c2${FORCED}${NO_PREVIEW}` +
        ' LIMIT 100 FORMAT JSON',
    );
  });

  it('re-emits numbers from their parsed value', () => {
    expect(ok('SELECT 007 AS a, 0.50 AS b, -0 AS c, 123456789012345 AS d FROM requests').sql).toBe(
      `SELECT 7 AS c1 , 0.50 AS c2 , 0 AS c3 , 123456789012345 AS c4${FORCED}${NO_PREVIEW}` +
        ' LIMIT 100 FORMAT JSON',
    );
  });

  it('compiles the coworker query with content != asset', () => {
    const result = ok(
      "SELECT path, user_agent, count() AS hits FROM requests WHERE host='docs.example.com' " +
        "AND status=200 AND content!='asset' GROUP BY path, user_agent ORDER BY hits DESC LIMIT 10000",
    );
    expect(result.sql).toBe(
      `SELECT blob17 AS c1 , blob16 AS c2 , SUM ( _sample_interval ) AS c3${FORCED}${NO_PREVIEW}` +
        " AND ( ( ( blob18 = 'docs.example.com' ) AND ( toUInt32 ( blob4 ) = 200 ) AND ( double7 != 7 ) ) )" +
        ' GROUP BY blob17 , blob16 ORDER BY c3 DESC LIMIT 10000 FORMAT JSON',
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
        ` AND ( ( ( blob18 = 'docs.example.com' ) AND ( toUInt32 ( blob4 ) = 200 ) AND ${likes} ) )` +
        ' GROUP BY blob17 , blob16 ORDER BY c3 DESC LIMIT 10000 FORMAT JSON',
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
        ` , SUM ( if ( ( double5 > 0 ) , ( ${si} * double2 ) , 0 ) ) AS c5` +
        ` , ( SUM ( ( ${si} * double3 ) ) / SUM ( ${si} ) ) AS c6` +
        ` , ( SUM ( if ( ( toUInt32 ( blob4 ) = 200 ) , ( ${si} * double3 ) , 0 ) ) / SUM ( if ( ( toUInt32 ( blob4 ) = 200 ) , ${si} , 0 ) ) ) AS c7` +
        ' , min ( double3 ) AS c8 , max ( timestamp ) AS c9' +
        ` , quantileExactWeighted ( 0.95 ) ( double3 , ${si} ) AS c10` +
        `${FORCED}${NO_PREVIEW} GROUP BY blob18 LIMIT 100 FORMAT JSON`,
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

  it('accepts count(*) as count()', () => {
    expect(ok('SELECT count(*) AS n FROM requests').sql).toBe(
      `SELECT SUM ( _sample_interval ) AS c1${FORCED}${NO_PREVIEW} LIMIT 100 FORMAT JSON`,
    );
  });

  it('maps content and cache names to codes and keeps their column types', () => {
    const result = ok(
      "SELECT content, cache, count() AS n FROM requests WHERE content IN ('page', 'markdown') " +
        "AND 'hit' != cache AND content NOT IN ('asset') GROUP BY content, cache ORDER BY n DESC",
    );
    expect(result.sql).toBe(
      `SELECT double7 AS c1 , double8 AS c2 , SUM ( _sample_interval ) AS c3${FORCED}${NO_PREVIEW}` +
        ' AND ( ( ( double7 IN ( 1 , 2 ) ) AND ( double8 != 2 ) AND ( double7 NOT IN ( 7 ) ) ) )' +
        ' GROUP BY double7 , double8 ORDER BY c3 DESC LIMIT 100 FORMAT JSON',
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
        ' GROUP BY ( double10 > 0 ) LIMIT 100 FORMAT JSON',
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
        " GROUP BY toStartOfInterval ( timestamp , INTERVAL '5' MINUTE ) ORDER BY c1 ASC LIMIT 100 FORMAT JSON",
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
        " GROUP BY lower ( blob18 ) HAVING ( ( ( SUM ( _sample_interval ) > 10 ) AND ( lower ( blob18 ) != '' ) ) )" +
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
        " AND ( ( ( position ( blob17 , '.md' ) > 0 ) AND ( double3 NOT BETWEEN 0 AND 10 )" +
        " AND ( NOT empty ( blob16 ) ) AND ( substring ( blob18 , 1 , 4 ) = 'docs' )" +
        " AND ( blob18 ILIKE '%Example%' ) ) )" +
        " GROUP BY if ( startsWith ( blob17 , '/docs' ) , 'docs' , 'other' ) LIMIT 100 FORMAT JSON",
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
    expect(() => compile('SELECT host FROM requests', { projectId: "proj_x' OR 1=1" })).toThrow(
      TypeError,
    );
    expect(() =>
      compile('SELECT host FROM requests', { dataset: 'void_requests WHERE 1' }),
    ).toThrow(TypeError);
    expect(() => compile('SELECT host FROM requests', { dataset: 'Void' })).toThrow(TypeError);
    expect(() => compile('SELECT host FROM requests', { from: OPTIONS.to })).toThrow(RangeError);
    expect(() => compile('SELECT host FROM requests', { from: new Date('nope') })).toThrow(
      RangeError,
    );
    expect(() =>
      compile('SELECT host FROM requests', { from: new Date('2026-09-01T00:00:00Z') }),
    ).toThrow(RangeError);
    expect(() => compile('SELECT host FROM requests', { maxRows: 10_001 })).toThrow(RangeError);
    expect(() => compile('SELECT host FROM requests', { maxRows: 0 })).toThrow(RangeError);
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
  for (const column of ['path', 'page_path', 'referrer_host', 'user_agent']) {
    it(`refuses ${column} anywhere`, () => {
      fails(`SELECT ${column} FROM requests`, 'not recorded on this platform', { minimal: true });
      fails(
        `SELECT count() AS n FROM requests WHERE ${column} = 'x'`,
        'not recorded on this platform',
        {
          minimal: true,
        },
      );
      fails(
        `SELECT count() AS n FROM requests GROUP BY ${column}`,
        'not recorded on this platform',
        {
          minimal: true,
        },
      );
    });
  }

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
    ['SELECT nope FROM requests', 'Unknown column nope'],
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
    ['SELECT _sample_interval AS s FROM requests', 'raw Analytics Engine names'],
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
    ['SELECT topK(10)(path) AS t FROM requests', 'Expected FROM requests'],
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
      `${FORCED}${NO_PREVIEW} GROUP BY blob18 HAVING ( ( ( 1 = 1 ) OR ( SUM ( _sample_interval ) > 0 ) ) )`,
    );
  });

  it('limits nesting depth', () => {
    const nested = (depth: number) =>
      `SELECT count() AS n FROM requests WHERE ${'('.repeat(depth)}status = 1${')'.repeat(depth)}`;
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
    ok(`SELECT host FROM requests WHERE status IN (${values(100)})`);
    fails(`SELECT host FROM requests WHERE status IN (${values(101)})`, 'at most 100 values');
    fails(`SELECT ${'a'.repeat(65)} FROM requests`, 'at most 64 characters');
    fails(
      `SELECT host FROM requests WHERE host = '${'a'.repeat(1025)}'`,
      'at most 1024 characters',
    );
  });

  it('never emits unsafe SQL for random token soup', () => {
    // A fixed-seed generator over fragments that try to break out of the group.
    const fragments = [
      'SELECT',
      'FROM',
      'requests',
      'void_requests',
      'WHERE',
      'AND',
      'OR',
      'NOT',
      '(',
      ')',
      ',',
      'count()',
      'AS',
      'n',
      'host',
      'path',
      'status',
      'bytes',
      '=',
      '!=',
      '<',
      '>',
      '-',
      '--',
      '/',
      '*',
      '/*',
      '*/',
      '+',
      '%',
      '1',
      '-1',
      '0.5',
      "'a'",
      "'x'",
      "''",
      "'",
      '\\',
      ';',
      'UNION',
      'blob1',
      'GROUP',
      'BY',
      'ORDER',
      'LIMIT',
      '10',
      'HAVING',
      'LIKE',
      "'%'",
      'IN',
      'BETWEEN',
      'TRUE',
      'FALSE',
      'is_preview',
      'content',
      "'asset'",
      'lower(',
      'if(',
      '\n',
      'FORMAT',
      'JSON',
      'SETTINGS',
      'time',
      "'2026-12-10'",
      'DESC',
      'sum(',
      'quantile(',
    ];
    let seed = 24_301;
    const random = () => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      return seed / 4_294_967_296;
    };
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
    let seed = 1234;
    const random = () => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      return seed / 4_294_967_296;
    };
    const pick = <T>(items: ReadonlyArray<T>): T => items[Math.floor(random() * items.length)];
    const strings = ["'a'", "') OR (1 = 1'", "'FROM void_requests'", "'%'", "'x y'", "''"];
    const literals = ['1', '-1', '0.5', '- 1', '200'];
    const numbers = [...literals, '-(1)', '-bytes'];
    const condition = (depth: number): string => {
      const roll = random();
      if (depth > 3 || roll < 0.35) {
        return pick([
          `host = ${pick(strings)}`,
          `status ${pick(['=', '!=', '<', '>=', '<>'])} ${pick(numbers)}`,
          `bytes - ${pick(numbers)} > ${pick(numbers)}`,
          `path ${pick(['LIKE', 'NOT LIKE', 'ILIKE'])} ${pick(strings)}`,
          `status IN (${pick(literals)}, ${pick(literals)})`,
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
    }
  });
});
