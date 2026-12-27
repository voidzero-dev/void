/** @jsxImportSource react */

import { Link } from '@void/react';
import { ACTIVE_BUILD_STATUSES } from '../../../build-status.ts';
import type { Build } from '../../../types.ts';
import { AdminTable } from './AdminTable.tsx';
import { formatDateTime, parseUtcDate } from './format.ts';
import { StatusBadge } from './StatusBadge.tsx';

function isActive(status: Build['status']): boolean {
  return (ACTIVE_BUILD_STATUSES as ReadonlyArray<Build['status']>).includes(status);
}

export function BuildStatus({ status }: { status: Build['status'] }) {
  return (
    <StatusBadge
      label={status}
      variant={
        status === 'complete'
          ? 'success'
          : status === 'failed' || status === 'cancelled'
            ? 'error'
            : isActive(status)
              ? 'warning'
              : 'neutral'
      }
    />
  );
}

function duration(build: Build): string {
  if (!build.started_at) {
    return '-';
  }
  const start = parseUtcDate(build.started_at).getTime();
  const end = build.completed_at ? parseUtcDate(build.completed_at).getTime() : Date.now();
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) {
    return '-';
  }
  const seconds = Math.floor((end - start) / 1000);
  if (seconds < 60) {
    return `${seconds}s`;
  }
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function BuildTable({ builds, tz }: { builds: ReadonlyArray<Build>; tz?: string }) {
  if (builds.length === 0) {
    return (
      <p>
        <em>No builds.</em>
      </p>
    );
  }
  return (
    <AdminTable>
      <thead>
        <tr>
          <th>ID</th>
          <th>Status</th>
          <th>Executor</th>
          <th>Instance</th>
          <th>Commit</th>
          <th>Branch</th>
          <th>Started</th>
          <th>Duration</th>
        </tr>
      </thead>
      <tbody>
        {builds.map((b) => {
          const active = isActive(b.status);
          return (
            <tr key={b.id} className={active ? 'build-active' : undefined}>
              <td>
                <Link className="void-admin-resource-link" href={`/admin/builds/${b.id}`}>
                  {b.id}
                </Link>
              </td>
              <td>
                <BuildStatus status={b.status} />
              </td>
              <td>{b.executor}</td>
              <td>{b.instance_type ?? '-'}</td>
              <td>{b.commit_sha ? b.commit_sha.slice(0, 7) : '-'}</td>
              <td>{b.branch ?? '-'}</td>
              <td>{b.started_at ? formatDateTime(b.started_at, tz) : '-'}</td>
              <td>
                <span suppressHydrationWarning>{duration(b)}</span>
              </td>
            </tr>
          );
        })}
      </tbody>
    </AdminTable>
  );
}
