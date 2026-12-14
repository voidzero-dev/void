/**
 * Read-only Analytics Engine checks still open in design doc 0101 (Phase 0 checks 2 and 4),
 * run with the shipped CORE and DIMS query builders. Every call is one AE SQL read on the
 * REST endpoint; nothing is written anywhere.
 *
 * Run from the repository root with a token that has only Account Analytics Read:
 *   CLOUDFLARE_API_TOKEN=... node --experimental-transform-types platform/scripts/insights-spike.ts \
 *     --account <account id> --dataset void_requests_staging [--to <ISO time>]
 *
 * Windows end at the hour before `--to` (default now). Output is one JSON summary with counts,
 * timings and headers. It prints no project IDs, paths or user agents, so it can be pasted into
 * the design doc. The checks cost about 18 reads; run them away from a deploy burst.
 */
import { parseArgs } from 'node:util';
import {
  buildCoreQuery,
  isDatasetName,
} from '../packages/api/src/analytics/insights/core-query.ts';
import {
  DIMS_FAMILIES,
  buildDimsQuery,
} from '../packages/api/src/analytics/insights/dims-query.ts';
import { isProjectId } from '../packages/api/src/id.ts';

const { values } = parseArgs({
  options: { account: { type: 'string' }, dataset: { type: 'string' }, to: { type: 'string' } },
});
const token = process.env.CLOUDFLARE_API_TOKEN;
const { account, dataset } = values;
const end = Math.floor((values.to ? Date.parse(values.to) : Date.now()) / 3_600_000) * 3_600_000;
if (!account || !dataset || !token || !isDatasetName(dataset) || Number.isNaN(end)) {
  console.error(
    'Usage: CLOUDFLARE_API_TOKEN=... node --experimental-transform-types insights-spike.ts' +
      ' --account <id> --dataset <letters, digits, _> [--to <ISO time>]',
  );
  process.exit(2);
}
const to = new Date(end);
const since = (hours: number) => new Date(end - hours * 3_600_000);
const shard = { lo: null, hi: null };

async function sql(query: string) {
  const started = performance.now();
  const response = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`,
    { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: query },
  );
  const text = await response.text();
  const body = response.ok ? (JSON.parse(text) as { data: Array<Record<string, unknown>> }) : null;
  return {
    status: response.status,
    elapsedMs: Math.round(performance.now() - started),
    bytes: text.length,
    rows: body?.data.length ?? 0,
    data: body?.data ?? [],
    error: body ? null : text.slice(0, 200),
    ratelimit: response.headers.get('ratelimit'),
    abrMultiplier: response.headers.get('x-abr-multiplier'),
  };
}

/** Timing and size of one answer, without its rows. */
async function shape(query: string) {
  const { data: _rows, ratelimit: _ratelimit, ...rest } = await sql(query);
  return rest;
}

const window = (hours: number) =>
  `timestamp >= toDateTime('${since(hours).toISOString().slice(0, 19).replace('T', ' ')}')` +
  ` AND timestamp < toDateTime('${to.toISOString().slice(0, 19).replace('T', ' ')}')`;
const counts = `count() AS n, SUM(_sample_interval) AS r, max(_sample_interval) AS maxsi`;

const report: Record<string, unknown> = { dataset, to: to.toISOString() };

// Check 2: size, memory and time of every shipped query over the full dataset (one shard).
const check2: Record<string, unknown> = {
  core15m: await shape(
    buildCoreQuery({ dataset, grainSeconds: 300, from: since(0.25), to, shard }),
  ),
  settle1h: await shape(buildCoreQuery({ dataset, grainSeconds: 3600, from: since(1), to, shard })),
};
for (const family of DIMS_FAMILIES) {
  for (const hours of [1, 24]) {
    const query = buildDimsQuery({ dataset, family, from: since(hours), to, target: { shard } });
    check2[`${family}_${hours}h`] = await shape(query);
  }
}
report.check2 = check2;

// Check 4: the busiest and quietest project of each window, alone and inside the
// cross-project GROUP BY, at hour and day scale.
const check4: Array<Record<string, unknown>> = [];
for (const hours of [1, 24]) {
  const cross = await sql(
    `SELECT blob1 AS p, ${counts} FROM ${dataset} WHERE ${window(hours)} GROUP BY p ORDER BY r DESC FORMAT JSON`,
  );
  report.ratelimit ??= cross.ratelimit;
  const rows = cross.data.filter((row) => isProjectId(String(row.p)));
  const picks = rows.length > 1 ? [rows[0], ...rows.slice(-1)] : rows;
  for (const [index, { p, ...inCross }] of picks.entries()) {
    const alone = await sql(
      `SELECT ${counts} FROM ${dataset} WHERE ${window(hours)} AND blob1 = '${String(p)}' FORMAT JSON`,
    );
    check4.push({
      hours,
      project: index === 0 ? 'busiest' : 'quietest',
      cross: inCross,
      crossAbr: cross.abrMultiplier,
      alone: alone.data[0] ?? null,
      aloneAbr: alone.abrMultiplier,
    });
  }
}
report.check4 = check4;

console.log(JSON.stringify(report, null, 2));
