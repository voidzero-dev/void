import { outro } from '@voidzero-dev/vite-plus-prompts';
import { getToken } from './auth.ts';
import { PlatformClient } from './client.ts';
import type { RequestEntry, RequestsResult } from './client.ts';
import { cleanLine, dim, formatCount, pc, log } from './output.ts';
import { MINIMAL_REQUEST_DETAIL_NOTE } from './platform-runtime-logs.ts';
import type { ProjectArgs } from './project-args.ts';
import { readProjectConfig } from './project.ts';
import { displayWidth, fit } from './text-width.ts';

export type RequestsArgs = Extract<ProjectArgs, { subcommand: 'requests' }>;

/** A user agent is cut to the rest of the line, but never to fewer columns than this. */
const MIN_USER_AGENT_WIDTH = 16;

export async function runRequestsCommand(root: string, args: RequestsArgs): Promise<void> {
  const { range, status, limit, json } = args;
  if (!json) {
    console.log();
  }

  const token = getToken(root);
  if (!token) {
    log.error('Not logged in. Run `void account login` first.');
    process.exit(1);
  }

  if (!/^\d+(m|h|d)$/.test(range)) {
    log.error(`requests: Invalid range '${range}'. Use a format like 15m, 2h, or 3d.`);
    process.exit(1);
  }

  const linked = readProjectConfig(root);
  if (!linked) {
    log.error('No linked project. Run `void project link` first.');
    process.exit(1);
  }

  const client = new PlatformClient(token, { root });

  let result: RequestsResult;
  try {
    result = await client.getRequests(linked.projectId, range, limit, status || undefined);
  } catch (err) {
    log.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  const { entries } = result;

  if (json) {
    console.log(JSON.stringify(entries));
    return;
  }

  if (result.runtimeLogs === 'minimal') {
    console.log(dim(MINIMAL_REQUEST_DETAIL_NOTE));
  }

  if (entries.length === 0) {
    const suffix = status ? ` matching status ${status}` : '';
    outro(`No requests found in the last ${range}${suffix}.`);
    return;
  }

  const columns = process.stdout.columns || 80;
  for (const entry of entries) {
    console.log(requestLine(entry, columns));
  }

  const count = formatCount(entries.length, 'request');
  // The platform keeps the newest rows when there are more than the limit.
  outro(dim(entries.length >= limit ? `${count}, the newest in the last ${range}` : count));
}

/**
 * `time method status type duration  host+path  user agent`. Path and user agent come from
 * visitors, so every field goes through `cleanLine`; the user agent is cut to fit `columns`.
 * Older platforms send no host, path or user agent, and the line ends after the duration.
 */
export function requestLine(entry: RequestEntry, columns: number): string {
  const time = formatTime(entry.timestamp);
  const method = cleanLine(entry.method || '-').padEnd(4);
  const status = cleanLine(entry.status || '-');
  const type = cleanLine(entry.type || '-').padEnd(6);
  const duration = (
    Number.isFinite(entry.durationMs) ? `${Math.round(entry.durationMs)}ms` : ''
  ).padStart(6);

  const statusNum = Number.parseInt(status, 10);
  const coloredStatus =
    statusNum >= 500 ? pc.red(status) : statusNum >= 400 ? pc.yellow(status) : status;

  let plain = `${time} ${method} ${status} ${type} ${duration}`;
  let line = `${dim(time)} ${method} ${coloredStatus} ${dim(type)} ${dim(duration)}`;
  const target = `${cleanLine(entry.host ?? '')}${cleanLine(entry.path ?? '')}`;
  if (target) {
    plain += `  ${target}`;
    line += `  ${target}`;
  }
  const agent = cleanLine(entry.userAgent ?? '');
  if (agent) {
    const room = Math.max(MIN_USER_AGENT_WIDTH, columns - displayWidth(plain) - 2);
    line += `  ${dim(fit(agent, room))}`;
  }
  return line.trimEnd();
}

// Analytics Engine returns `YYYY-MM-DD HH:MM:SS` in UTC (no zone); parse as UTC
// and render in the local timezone, matching `project logs`.
function formatTime(ts: string): string {
  const d = new Date(`${ts.replace(' ', 'T')}Z`);
  return Number.isNaN(d.getTime()) ? ts : d.toLocaleTimeString('en-GB', { hour12: false });
}
