/** @jsxImportSource react */

import { Button } from '@nkzw/design';
import type { PlatformLifecycleOperation } from '@void/platform';
import { useNavigation, useRouter } from '@void/react';
import { Activity, Check, Clock, Minus, Pause, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { PlatformStatusSnapshot } from '../../platform-status.ts';
import type { PlatformVersionStatus } from '../../platform-upgrade.ts';
import { formatDateTime } from './format.ts';
import { InlineCode } from './InlineCode.tsx';
import { Layout } from './Layout.tsx';
import { NewVersionNotice } from './NewVersionNotice.tsx';
import { PageStack } from './PageStack.tsx';
import {
  DailyVersionCheckSwitch,
  PlatformVersionLine,
  VersionCheckCard,
} from './PlatformVersionCard.tsx';
import { SectionStack } from './SectionStack.tsx';
import { LastCheckedTime, StatusCard } from './StatusCard.tsx';
import type { StatusCardState } from './StatusCard.tsx';

// After an upgrade, an open page can get a phase or an action that only the new release knows.
const PHASE_LABELS: Record<PlatformLifecycleOperation['phase'], string> = {
  preparing: 'Preparing the platform',
  deploying: 'Deploying services',
  verifying: 'Verifying the platform',
  enabling: 'Enabling traffic and verifying cutover',
  'waiting-for-dns': 'Waiting for DNS',
  'waiting-for-sandbox-drain': 'Waiting for Sandbox drain',
  complete: 'Operation complete',
  failed: 'Operation needs attention',
};
const ACTION_LABELS: Record<PlatformLifecycleOperation['action'], string> = {
  install: 'Installation',
  upgrade: 'Upgrade',
  rollback: 'Rollback',
  repair: 'Repair',
  enable: 'Enable',
};

/** How often one change of the version can load the page's data. */
const LOADS_PER_CHANGE = 4;

export function PlatformStatusPage({
  platformName,
  username,
  snapshot,
  version,
  tz,
}: {
  platformName: string;
  username?: string;
  snapshot: PlatformStatusSnapshot | null;
  version: PlatformVersionStatus | null;
  tz?: string;
}) {
  const [current, setCurrent] = useState(snapshot);
  const [connection, setConnection] = useState<'current' | 'unavailable' | 'expired'>(
    snapshot ? 'current' : 'unavailable',
  );
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    const poll = async () => {
      if (document.visibilityState === 'hidden') {
        timer = setTimeout(poll, 5000);
        return;
      }
      try {
        const response = await fetch('/admin/status.json', {
          cache: 'no-store',
          credentials: 'same-origin',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
        });
        if (stopped) {
          return;
        }
        if (response.redirected || response.status === 401 || response.status === 403) {
          setConnection('expired');
          return;
        }
        if (!response.ok || !response.headers.get('Content-Type')?.includes('application/json')) {
          throw new Error('Status unavailable');
        }
        const next: PlatformStatusSnapshot = await response.json();
        if (stopped) {
          return;
        }
        setCurrent(next);
        setConnection('current');
      } catch {
        if (stopped) {
          return;
        }
        setConnection('unavailable');
      }
      if (!stopped) {
        timer = setTimeout(poll, 5000);
      }
    };
    void poll();
    return () => {
      stopped = true;
      controller.abort();
      clearTimeout(timer);
    };
  }, [refresh]);

  // The version line, the notice and the arrow in the navigation come with the page. They change
  // when maintenance starts, and when it ends with another version. While Cloudflare rolls out new
  // Workers, an old one can still answer, so the next polls load them again. That has a limit,
  // because the page's answer can keep differing from the poll's.
  const router = useRouter();
  const navigating = useNavigation().state !== 'idle';
  // After a rollback, a release from before the version checks sends no version.
  const liveVersion = current?.platformVersion ?? null;
  const pageVersion = version?.platformVersion ?? null;
  const change = useRef<{ version?: string | null; loadsLeft: number }>({
    version: pageVersion,
    loadsLeft: 0,
  });
  const lastPoll = useRef(snapshot);
  // A layout effect, because a click between a render and a later effect starts a navigation that
  // this render doesn't know about.
  useLayoutEffect(() => {
    // A refresh would cancel a navigation. If the page is still here after it, this runs again.
    if (navigating) {
      return;
    }
    // A load changes the page and the router, but only a poll can cause the next one.
    if (!current || current === lastPoll.current) {
      return;
    }
    lastPoll.current = current;
    const { version: lastVersion } = change.current;
    if (liveVersion !== lastVersion) {
      change.current = { version: liveVersion, loadsLeft: LOADS_PER_CHANGE };
    }
    // Refresh status leaves no last version, and loads the data even if the page has this version.
    if (
      (lastVersion === undefined || pageVersion !== liveVersion) &&
      change.current.loadsLeft > 0
    ) {
      change.current.loadsLeft--;
      void router.refresh();
    }
  }, [current, liveVersion, navigating, pageVersion, router]);
  const refreshStatus = () => {
    // The next poll counts as a change. Without an answer to it, the last status stays.
    change.current = { loadsLeft: 0 };
    setRefresh((value) => value + 1);
  };

  const operation = current?.checkpoint?.operation;
  const rollbackWait = current?.checkpoint?.rollbackWait;
  const waiting =
    operation?.phase === 'waiting-for-dns' || operation?.phase === 'waiting-for-sandbox-drain';
  const failed =
    rollbackWait === 'stopped' ||
    operation?.phase === 'failed' ||
    (current?.checkpoint?.status === 'failed' && (!operation || operation.phase === 'complete'));
  const needsAttention = failed || waiting;
  const trafficLabel = !current
    ? 'Unknown'
    : current.traffic === 'paused'
      ? 'Traffic paused'
      : 'Traffic enabled';
  const phaseLabel = rollbackWait
    ? rollbackWait === 'stopped'
      ? 'Stopped, new deployments fail'
      : 'Waiting for deployments to end'
    : failed
      ? 'Operation needs attention'
      : operation
        ? (PHASE_LABELS[operation.phase] ?? 'Operation in progress')
        : current?.checkpoint
          ? `Installation ${current.checkpoint.status}`
          : 'Installation status unavailable';
  const actionLabel = operation ? (ACTION_LABELS[operation.action] ?? 'Operation') : 'Installation';
  const lifecycleState: StatusCardState = failed
    ? 'error'
    : waiting
      ? 'waiting'
      : rollbackWait
        ? 'loading'
        : operation?.phase === 'complete' ||
            (!operation && current?.checkpoint?.status === 'installed')
          ? 'healthy'
          : operation || current?.checkpoint
            ? 'loading'
            : 'unavailable';
  const state: StatusCardState =
    connection !== 'current'
      ? 'unavailable'
      : failed
        ? 'error'
        : waiting || current?.traffic === 'paused'
          ? 'waiting'
          : lifecycleState === 'loading'
            ? 'loading'
            : 'healthy';
  const LifecycleIcon =
    lifecycleState === 'error'
      ? X
      : lifecycleState === 'waiting'
        ? Clock
        : lifecycleState === 'healthy'
          ? Check
          : lifecycleState === 'loading'
            ? Activity
            : Minus;
  // A paused platform has no version here. Writes fail then, so the page only follows the operation.
  const shownVersion = current && version?.platformVersion !== liveVersion ? null : version;
  const TrafficIcon = !current ? Minus : current.traffic === 'paused' ? Pause : Check;

  return (
    <Layout platformName={platformName} username={username} title="Platform status">
      <PageStack className="void-platform-status">
        <div className="void-platform-status-heading">
          <SectionStack as="div">
            <h1>Platform status</h1>
            {shownVersion ? (
              <PlatformVersionLine version={shownVersion} />
            ) : (
              <p>
                Follow upgrade and rollback progress. This page is read-only during maintenance.
              </p>
            )}
          </SectionStack>
          <div className="void-platform-status-actions">
            {shownVersion?.comparable && <DailyVersionCheckSwitch daily={shownVersion.daily} />}
            <Button type="button" onClick={refreshStatus} variant="quiet" size="small">
              Refresh status
            </Button>
          </div>
        </div>

        {shownVersion && <NewVersionNotice tz={tz} />}

        <StatusCard
          title="Current status"
          state={state}
          statusLabel={
            connection !== 'current'
              ? 'Live status unavailable'
              : needsAttention || lifecycleState === 'loading'
                ? phaseLabel
                : trafficLabel
          }
          headerAccessory={
            <LastCheckedTime
              checkedAt={current ? Date.parse(current.checkedAt) : undefined}
              unavailable={connection !== 'current'}
            />
          }
        >
          <ul className="void-platform-status-summary" aria-label="Installation and traffic">
            {(operation || failed) && (
              <li data-state={connection !== 'current' ? 'unavailable' : lifecycleState}>
                <span className="void-admin-health-indicator" aria-hidden="true">
                  <LifecycleIcon size={16} />
                </span>
                <span>
                  <span className="void-platform-status-summary-label">
                    {rollbackWait ? ACTION_LABELS.rollback : actionLabel}
                  </span>
                  <strong>{phaseLabel}</strong>
                </span>
              </li>
            )}
            <li
              data-state={
                connection !== 'current' || !current
                  ? 'unavailable'
                  : current.traffic === 'paused'
                    ? 'waiting'
                    : 'healthy'
              }
            >
              <span className="void-admin-health-indicator" aria-hidden="true">
                <TrafficIcon size={16} />
              </span>
              <span>
                <span className="void-platform-status-summary-label">Application traffic</span>
                <strong>
                  {trafficLabel}
                  {current && connection !== 'current' ? ' (last confirmed)' : ''}
                </strong>
              </span>
            </li>
          </ul>

          <div
            className="void-platform-status-notice"
            data-state={connection}
            role="status"
            aria-live="polite"
          >
            {connection === 'expired' ? (
              <SectionStack as="div">
                <p>Sign in again to confirm the current status.</p>
                <a
                  href="/admin/login"
                  className="nkzw-button"
                  data-variant="primary"
                  data-size="small"
                >
                  Sign in again
                </a>
              </SectionStack>
            ) : connection === 'unavailable' ? (
              <p>
                Live status is unavailable.{' '}
                {current
                  ? 'Showing the last confirmed snapshot; it may be out of date.'
                  : 'The current operation and traffic state could not be confirmed.'}{' '}
                Progress is saved independently of this page.
              </p>
            ) : (
              <p>
                Refreshes every 5 seconds.
                {operation && ' Saved progress may remain unchanged during a phase.'}
              </p>
            )}
          </div>

          <div className="void-platform-status-grid">
            {current?.checkpoint && (
              <SectionStack aria-labelledby="platform-operation-heading">
                <h3 id="platform-operation-heading">{actionLabel}</h3>
                {operation ? (
                  <>
                    <p className="void-platform-status-version">
                      {operation.fromVersion ?? 'New installation'} <span aria-label="to">→</span>{' '}
                      {operation.toVersion}
                    </p>
                    <dl>
                      <dt>Started</dt>
                      <dd>{formatDateTime(operation.startedAt)}</dd>
                      <dt>Progress saved</dt>
                      <dd>{formatDateTime(operation.updatedAt)}</dd>
                      <dt>Installation state</dt>
                      <dd>{current?.checkpoint?.status}</dd>
                    </dl>
                  </>
                ) : (
                  <dl>
                    <dt>Version</dt>
                    <dd>{current.checkpoint.platformVersion}</dd>
                    <dt>Updated</dt>
                    <dd>{formatDateTime(current.checkpoint.updatedAt)}</dd>
                  </dl>
                )}
                {operation &&
                  !needsAttention &&
                  (operation.phase !== 'complete' || rollbackWait) && (
                    <p>
                      Keep the CLI command running until it finishes. Refreshing this page won’t
                      interrupt it.
                    </p>
                  )}
              </SectionStack>
            )}

            <SectionStack aria-labelledby="platform-traffic-heading">
              <h3 id="platform-traffic-heading">Traffic availability</h3>
              <p>
                {!current
                  ? 'Traffic status is unavailable. Try refreshing.'
                  : current.traffic === 'paused'
                    ? 'App traffic and dashboard changes are paused for maintenance. You can still sign in and follow progress here.'
                    : 'Maintenance mode is off. The platform is allowing requests to your apps.'}
              </p>
              {current?.traffic === 'enabled' &&
                operation &&
                ['deploying', 'verifying', 'enabling'].includes(operation.phase) && (
                  <p>Some apps may be temporarily unavailable while services are being updated.</p>
                )}
            </SectionStack>
          </div>

          {needsAttention && (
            <SectionStack
              className="void-platform-status-recovery"
              aria-labelledby="platform-recovery-heading"
            >
              <h3 id="platform-recovery-heading">Next step</h3>
              {current?.repairMessage ? (
                <p>
                  <InlineCode>{current.repairMessage}</InlineCode>
                </p>
              ) : (
                <>
                  <p>
                    {operation?.phase === 'waiting-for-dns'
                      ? 'Wait for the zone to become active, then rerun the lifecycle command.'
                      : operation?.phase === 'waiting-for-sandbox-drain'
                        ? 'Complete the remaining Sandbox drain work using the CLI, then rerun the lifecycle command. Traffic stays paused until the cutover is verified.'
                        : 'Review the CLI error and saved installation state. Resolve the error before resuming the same lifecycle command.'}
                  </p>
                  <p>
                    Use the recovery commands printed by the CLI and keep the same runtime files
                    {operation?.action === 'rollback'
                      ? ', including the rollback source runtime'
                      : ''}
                    . Reloading this page does not resume an operation.
                  </p>
                </>
              )}
            </SectionStack>
          )}
        </StatusCard>
        {shownVersion?.comparable && <VersionCheckCard version={shownVersion} tz={tz} />}
      </PageStack>
    </Layout>
  );
}
