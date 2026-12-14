/**
 * Read-only Analytics Engine checks behind the Insights design (design doc 0101, Phase 0).
 * Every call is one AE SQL read on the REST endpoint; nothing is written anywhere.
 *
 * Run from the repository root with a token that has only Account Analytics Read:
 *   CLOUDFLARE_API_TOKEN=... node platform/scripts/insights-spike.ts \
 *     --account <account id> --dataset void_requests_staging [--checks 1,2,3,4,6,7] [--to <ISO time>]
 *
 * Windows end at `--to` (default now), so an older test dataset can be read too.
 *
 * Output is one JSON summary with counts, timings and pass/fail per check. It prints no
 * project IDs, paths or user agents, so it can be pasted into the design doc.
 * The checks cost about 25 reads; run them away from a deploy burst.
 */
import { parseArgs } from 'node:util';

const SI = '_sample_interval';

type Answer = Readonly<{
  status: number;
  elapsedMs: number;
  bytes: number;
  rows: number;
  rowsBeforeLimit: number | null;
  data: ReadonlyArray<Record<string, unknown>>;
  error: string | null;
  ratelimit: string | null;
  ratelimitPolicy: string | null;
  abrMultiplier: string | null;
}>;

const { values } = parseArgs({
  options: {
    account: { type: 'string' },
    dataset: { type: 'string' },
    checks: { type: 'string', default: '1,2,3,4,6,7' },
    to: { type: 'string' },
  },
});
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!values.account || !values.dataset || !token) {
  console.error(
    'Usage: CLOUDFLARE_API_TOKEN=... node insights-spike.ts --account <id> --dataset <name>',
  );
  process.exit(2);
}
const account = values.account;
const dataset = values.dataset;
if (!isPlainName(dataset)) {
  console.error('--dataset must be letters, digits and underscores');
  process.exit(2);
}
const windowEnd = values.to ? new Date(values.to) : new Date();
if (Number.isNaN(windowEnd.getTime())) {
  console.error('--to must be an ISO time');
  process.exit(2);
}
const checks = new Set(values.checks.split(',').map((check) => check.trim()));

function isPlainName(value: string): boolean {
  if (value.length === 0) {
    return false;
  }
  for (const char of value) {
    const lower = char >= 'a' && char <= 'z';
    const upper = char >= 'A' && char <= 'Z';
    const digit = char >= '0' && char <= '9';
    if (!lower && !upper && !digit && char !== '_') {
      return false;
    }
  }
  return true;
}

async function sql(query: string): Promise<Answer> {
  const started = performance.now();
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
      body: query,
    },
  );
  const text = await response.text();
  const elapsedMs = Math.round(performance.now() - started);
  const base = {
    status: response.status,
    elapsedMs,
    bytes: text.length,
    ratelimit: response.headers.get('ratelimit'),
    ratelimitPolicy: response.headers.get('ratelimit-policy'),
    abrMultiplier: response.headers.get('x-abr-multiplier'),
  };
  if (!response.ok) {
    return { ...base, rows: 0, rowsBeforeLimit: null, data: [], error: text.slice(0, 200) };
  }
  const body = JSON.parse(text) as {
    data: Array<Record<string, unknown>>;
    rows: number;
    rows_before_limit_at_least?: number;
  };
  return {
    ...base,
    rows: body.rows,
    rowsBeforeLimit: body.rows_before_limit_at_least ?? null,
    data: body.data,
    error: null,
  };
}

/** Timing and size of one answer, without its rows. */
function shape(answer: Answer) {
  return {
    status: answer.status,
    elapsedMs: answer.elapsedMs,
    bytes: answer.bytes,
    rows: answer.rows,
    rowsBeforeLimit: answer.rowsBeforeLimit,
    abrMultiplier: answer.abrMultiplier,
    error: answer.error,
  };
}

/** `YYYY-MM-DD hh:mm:ss` in UTC, the form `toDateTime` reads. */
function format(date: Date): string {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

function window(hours: number): string {
  const to = windowEnd;
  const from = new Date(to.getTime() - hours * 3_600_000);
  return `timestamp >= toDateTime('${format(from)}') AND timestamp < toDateTime('${format(to)}')`;
}

/** The CORE column list (plan "reports"), with geometric histogram bounds from 1 ms to 30 s. */
function coreColumns(ratio: number): Array<string> {
  const bounds: Array<number> = [];
  for (let bound = 1; bound < 30_000; bound *= ratio) {
    bounds.push(Math.round(bound * 100) / 100);
  }
  bounds.push(30_000);
  return [
    `SUM(${SI}) AS req`,
    `SUM(${SI} * double2) AS bytes`,
    `SUM(${SI} * double5) AS views`,
    `SUM(${SI} * double9) AS visits`,
    `SUM(if(blob15 != '', ${SI}, 0)) AS bot_req`,
    `SUM(if(blob15 != '' AND double5 > 0, ${SI}, 0)) AS bot_views`,
    `SUM(if(blob4 LIKE '4%', ${SI}, 0)) AS s4`,
    `SUM(if(blob4 = '404', ${SI}, 0)) AS s404`,
    `SUM(if(blob4 LIKE '4%' AND blob15 != '', ${SI}, 0)) AS bot_s4`,
    `SUM(if(blob4 LIKE '5%', ${SI}, 0)) AS s5`,
    `SUM(if(blob6 != '', ${SI}, 0)) AS pfail`,
    ...[2, 3, 4, 5, 6].map((code) => `SUM(if(double8 = ${code}, ${SI}, 0)) AS cache${code}`),
    `quantileExactWeighted(0.5)(double3, ${SI}) AS p50`,
    `quantileExactWeighted(0.95)(double3, ${SI}) AS p95`,
    ...bounds.map((bound, index) => `SUM(if(double3 < ${bound}, ${SI}, 0)) AS h${index + 1}`),
  ];
}

const base = `blob2 != 'browser' AND double10 = 0`;

function coreQuery(hours: number, grainSeconds: number, ratio: number): string {
  return `SELECT blob1 AS p, intDiv(toUnixTimestamp(timestamp), ${grainSeconds}) * ${grainSeconds} AS b, blob2 AS type, blob19 AS deploy, ${coreColumns(ratio).join(', ')} FROM ${dataset} WHERE ${base} AND ${window(hours)} GROUP BY p, b, type, deploy FORMAT JSON`;
}

function d4Query(hours: number): string {
  return `SELECT blob1 AS p, blob18 AS host, blob14 AS label, blob15 AS grp, blob17 AS path, double7 AS class, substring(blob4, 1, 1) AS sc, SUM(${SI}) AS req, SUM(${SI} * double5) AS views, SUM(${SI} * double2) AS bytes, max(timestamp) AS last FROM ${dataset} WHERE ${base} AND ${window(hours)} AND blob15 != '' GROUP BY p, host, label, grp, path, class, sc FORMAT JSON`;
}

function d5Query(hours: number): string {
  const bins = [50, 100, 200, 500, 1000, 2000, 5000, 10_000]
    .map((bound, index) => `SUM(if(double3 < ${bound}, ${SI}, 0)) AS b${index + 1}`)
    .join(', ');
  return `SELECT blob1 AS p, blob17 AS path, blob2 AS type, blob4 AS status, blob15 != '' AS is_bot, SUM(${SI}) AS req, ${bins}, max(timestamp) AS last FROM ${dataset} WHERE ${base} AND ${window(hours)} AND (blob4 LIKE '4%' OR blob4 LIKE '5%' OR blob2 IN ('ssr', 'isr', 'api')) GROUP BY p, path, type, status, is_bot FORMAT JSON`;
}

function quoted(id: string): string {
  for (const char of id) {
    if (char === "'" || char === '\\') {
      throw new Error('unexpected project ID');
    }
  }
  return `'${id}'`;
}

const report: Record<string, unknown> = { dataset, at: new Date().toISOString() };

const projects = await sql(
  `SELECT blob1 AS p, SUM(${SI}) AS r FROM ${dataset} WHERE ${window(24)} GROUP BY p ORDER BY p FORMAT JSON`,
);
const ids = projects.data.map((row) => String(row.p));
report.projects24h = ids.length;

if (checks.has('6')) {
  report.check6 = {
    ratelimit: projects.ratelimit,
    ratelimitPolicy: projects.ratelimitPolicy,
    abrMultiplier: projects.abrMultiplier,
  };
}

if (checks.has('1') && ids.length >= 2) {
  // Split the sorted IDs in half: the range and the IN list must count the same rows.
  const half = ids.slice(0, Math.ceil(ids.length / 2));
  const upper = ids[half.length];
  const range = await sql(
    `SELECT count(DISTINCT blob1) AS projects, SUM(${SI}) AS r FROM ${dataset} WHERE ${window(24)} AND blob1 < ${quoted(upper)} FORMAT JSON`,
  );
  const list = await sql(
    `SELECT count(DISTINCT blob1) AS projects, SUM(${SI}) AS r FROM ${dataset} WHERE ${window(24)} AND blob1 IN (${half.slice(0, 400).map(quoted).join(', ')}) FORMAT JSON`,
  );
  report.check1 = {
    range: range.data[0],
    inList: list.data[0],
    inListTruncated: half.length > 400,
    same: JSON.stringify(range.data[0]) === JSON.stringify(list.data[0]),
  };
}

if (checks.has('2')) {
  report.check2 = {
    core15m: shape(await sql(coreQuery(0.25, 300, 1.25))),
    settle1h: shape(await sql(coreQuery(1, 3600, 1.25))),
    d4hour: shape(await sql(d4Query(1))),
    d4day: shape(await sql(d4Query(24))),
    d5hour: shape(await sql(d5Query(1))),
    d5day: shape(await sql(d5Query(24))),
  };
}

if (checks.has('3')) {
  report.check3 = {
    bins27: shape(await sql(coreQuery(1, 3600, 1.5))),
    bins48: shape(await sql(coreQuery(1, 3600, 1.25))),
  };
}

if (checks.has('4') && ids.length > 0) {
  // The busiest and the quietest project of the last day, read alone and inside the
  // cross-project GROUP BY, at hour and day scale.
  const sorted = [...projects.data].sort((a, b) => Number(b.r) - Number(a.r));
  const picks = [sorted[0], sorted.at(-1)].filter((row) => row !== undefined);
  const result: Array<Record<string, unknown>> = [];
  for (const hours of [1, 24]) {
    const cross = await sql(
      `SELECT blob1 AS p, count() AS n, SUM(${SI}) AS r, max(${SI}) AS maxsi FROM ${dataset} WHERE ${window(hours)} GROUP BY p FORMAT JSON`,
    );
    for (const [index, pick] of picks.entries()) {
      const id = String(pick.p);
      const alone = await sql(
        `SELECT count() AS n, SUM(${SI}) AS r, max(${SI}) AS maxsi FROM ${dataset} WHERE ${window(hours)} AND blob1 = ${quoted(id)} FORMAT JSON`,
      );
      const inCross = cross.data.find((row) => row.p === id);
      result.push({
        hours,
        project: index === 0 ? 'busiest' : 'quietest',
        cross: inCross ? { n: inCross.n, r: inCross.r, maxsi: inCross.maxsi } : null,
        crossAbr: cross.abrMultiplier,
        alone: alone.data[0] ?? null,
        aloneAbr: alone.abrMultiplier,
      });
    }
  }
  report.check4 = result;
}

if (checks.has('7')) {
  const probe = async (query: string) => {
    const answer = await sql(query);
    return { status: answer.status, error: answer.error, data: answer.data };
  };
  report.check7 = {
    backslashQuote: await probe(`SELECT 'a\\'b' AS v FROM ${dataset} LIMIT 1 FORMAT JSON`),
    doubledQuote: await probe(`SELECT 'a''b' AS v FROM ${dataset} LIMIT 1 FORMAT JSON`),
    backslash: await probe(`SELECT 'a\\\\b' AS v FROM ${dataset} LIMIT 1 FORMAT JSON`),
    // A SELECT alias named like a column replaces it in WHERE when this counts every row.
    aliasShadow: await probe(
      `SELECT 'x' AS blob1, count() AS n FROM ${dataset} WHERE blob1 = 'x' AND ${window(24)} FORMAT JSON`,
    ),
  };
}

console.log(JSON.stringify(report, null, 2));
