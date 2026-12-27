/** @jsxImportSource react */

import { Button } from '@nkzw/design';
import { DISCONNECTED_REQUEST_OUTCOMES, isRecord } from '@void/deploy-core';
import { useEffect, useState } from 'react';
import { useFateClient, useView } from 'react-fate';
import type { ViewRef } from 'react-fate';
import {
  DeploymentLogSettingsView,
  DeploymentLogsView,
  deploymentLogsRequest,
} from '../../fate/views.ts';
import { CopyButton } from './CopyButton.tsx';
import { ChoiceField } from './FormControls.tsx';
import { SearchTypeahead } from './SearchTypeahead.tsx';
import { SectionStack } from './SectionStack.tsx';

type LogEntry = {
  timestamp: number;
  outcome: string;
  method?: string;
  url?: string;
  status?: string;
  logs?: ReadonlyArray<unknown>;
  exceptions?: ReadonlyArray<unknown>;
};

interface LogLevelColors {
  [key: string]: string | undefined;
}

const LEVEL_COLORS: LogLevelColors = {
  error: 'var(--nkzw-danger)',
  warn: 'var(--nkzw-orange-text)',
  info: 'var(--nkzw-muted)',
  log: 'var(--nkzw-muted)',
  debug: 'var(--nkzw-muted)',
};

function formatMessage(message: unknown): string {
  if (typeof message === 'string') {
    return message.slice(0, 500);
  }
  if (Array.isArray(message)) {
    return message.join(' ').slice(0, 500);
  }
  return JSON.stringify(message ?? null).slice(0, 500);
}

/**
 * Entries in a tail poll that earlier polls did not show. `seen` counts each
 * row shape: with minimal runtime logs two requests in the same millisecond
 * can look the same, and the server still returns one row for each.
 */
export function takeFreshTailEntries<T extends LogEntry>(
  latest: ReadonlyArray<T>,
  seen: Map<string, number>,
): Array<T> {
  const counts = new Map<string, number>();
  const fresh = latest.filter((entry) => {
    const key = JSON.stringify([
      entry.timestamp,
      entry.method,
      entry.url,
      entry.status,
      entry.outcome,
      entry.logs,
      entry.exceptions,
    ]);
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return count > (seen.get(key) ?? 0);
  });
  for (const [key, count] of counts) {
    seen.set(key, Math.max(seen.get(key) ?? 0, count));
  }
  return fresh;
}

const MINIMAL_RUNTIME_LOGS_NOTICE =
  'Log messages, exception messages and URLs are not recorded on this platform.';

function logMessages(entry: LogEntry) {
  return [
    ...(entry.logs ?? []).flatMap((log) =>
      isRecord(log)
        ? [
            {
              level: typeof log.level === 'string' ? log.level : 'log',
              text: formatMessage(log.message),
            },
          ]
        : [],
    ),
    ...(entry.exceptions ?? []).flatMap((exception) => {
      if (!isRecord(exception) || typeof exception.name !== 'string') {
        return [];
      }
      return [
        {
          level: 'error',
          text:
            typeof exception.message === 'string' && exception.message
              ? `${exception.name}: ${exception.message}`
              : exception.name,
        },
      ];
    }),
  ];
}

export function LogRow({ entry }: { entry: LogEntry }) {
  const messages = logMessages(entry);
  const statusCode = Number.parseInt(entry.status ?? '', 10);
  const statusColor =
    statusCode >= 500
      ? 'var(--nkzw-danger)'
      : statusCode >= 400
        ? 'var(--nkzw-orange-text)'
        : 'var(--nkzw-success)';
  const outcomeColor =
    entry.outcome === 'ok'
      ? 'var(--nkzw-success)'
      : DISCONNECTED_REQUEST_OUTCOMES.includes(entry.outcome)
        ? 'var(--nkzw-muted)'
        : 'var(--nkzw-danger)';
  return (
    <div
      style={{ padding: '4px 0', borderBottom: '1px solid var(--nkzw-border)', fontSize: '0.8rem' }}
    >
      <span style={{ color: 'var(--nkzw-muted)', marginRight: '8px' }}>
        {new Date(entry.timestamp).toLocaleTimeString()}
      </span>
      {entry.method && (
        <span style={{ marginRight: '8px', fontWeight: '600' }}>{entry.method}</span>
      )}
      {entry.method && entry.url && <span style={{ marginRight: '8px' }}>{entry.url}</span>}
      {entry.status && (
        <span style={{ color: statusColor, fontWeight: 600, marginRight: 8 }}>{entry.status}</span>
      )}
      <span style={{ color: outcomeColor }}>{entry.outcome}</span>
      {messages.length > 0 && (
        <div style={{ position: 'relative', marginTop: '4px', marginLeft: '24px' }}>
          <div style={{ position: 'absolute', top: '4px', right: '4px' }}>
            <CopyButton
              text={messages.map((message) => message.text || message.level).join('\n')}
            />
          </div>
          <pre
            style={{
              margin: '0',
              padding: '8px',
              background: 'var(--nkzw-canvas)',
              border: '1px solid var(--nkzw-border)',
              borderRadius: 'var(--radius-inner)',
              fontSize: '0.78rem',
              overflowX: 'auto',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
            }}
          >
            {messages.map((message, index) => (
              <div key={index}>
                <span
                  style={{
                    color: LEVEL_COLORS[message.level] ?? 'var(--nkzw-muted)',
                    fontWeight: 600,
                    textTransform: 'uppercase',
                    width: 50,
                    display: 'inline-block',
                  }}
                >
                  {message.level}
                </span>
                <span>{message.text}</span>
              </div>
            ))}
          </pre>
        </div>
      )}
    </div>
  );
}

export function DeploymentLogs({
  deploymentId,
  deploymentRef,
}: {
  deploymentId: string;
  deploymentRef: ViewRef<'AdminDeploymentDetail'>;
}) {
  const fate = useFateClient();
  const settings = useView(DeploymentLogSettingsView, deploymentRef);
  const { logRange: since, logLimit: count, logFilter: filter } = settings;
  const configure = (
    patch: Partial<Pick<typeof settings, 'logRange' | 'logLimit' | 'logFilter'>>,
  ) => fate.mutations.deploymentLogs.configure({ input: { id: String(settings.id), ...patch } });
  const [entries, setEntries] = useState<Array<LogEntry> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<'history' | 'tail' | 'paused'>('history');
  const [reload, setReload] = useState(0);
  const [minimal, setMinimal] = useState(false);
  const tailing = mode === 'tail';

  useEffect(() => {
    if (mode === 'paused') {
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const seen = new Map<string, number>();
    let pending = false;
    const load = async () => {
      if (pending) {
        return;
      }
      const request = deploymentLogsRequest(
        deploymentId,
        tailing ? '1m' : since,
        tailing ? 50 : count,
      );
      const retained = fate.retain(request, { retention: 'mounted' });
      pending = true;
      try {
        const { deploymentLogs: ref } = await fate.request(request, {
          mode: 'network-only',
          signal,
        });
        if (!ref) {
          throw new Error('Deployment logs are unavailable.');
        }
        const { data } = await fate.readView(DeploymentLogsView, ref);
        if (signal.aborted) {
          return;
        }
        setMinimal(data.runtimeLogs === 'minimal');
        if (!tailing) {
          setEntries(data.data);
          return;
        }
        const fresh = takeFreshTailEntries(data.data, seen);
        if (fresh.length > 0) {
          setEntries((current) => [...fresh, ...(current ?? [])]);
        }
      } catch (cause) {
        // A later tail poll can recover. History has no automatic retry.
        if (!signal.aborted && !tailing) {
          setError(cause instanceof Error ? cause.message : String(cause));
        }
      } finally {
        retained.dispose();
        pending = false;
      }
    };

    // oxlint-disable-next-line react/set-state-in-effect -- Reset the rows when replacing the external log query.
    setEntries(tailing ? [] : null);
    setError(null);
    void load();
    const timer = tailing ? setInterval(() => void load(), 3000) : undefined;
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [count, deploymentId, fate, mode, reload, since, tailing]);

  const query = filter.toLowerCase().trim();
  const visible = (entries ?? []).filter(
    (entry) =>
      !query ||
      [
        entry.outcome,
        entry.method,
        entry.url,
        entry.status,
        ...logMessages(entry).map((message) => message.text),
      ]
        .join(' ')
        .toLowerCase()
        .includes(query),
  );

  return (
    <SectionStack>
      <h2>Runtime Logs</h2>
      <div className="void-admin-inline-form">
        <ChoiceField
          id="log-since"
          label="Time"
          value={since}
          onChange={(value: string) => {
            setMode('history');
            void configure({ logRange: value });
          }}
          options={['1h', '6h', '24h', '7d']}
          width={100}
        />
        <Button
          type="button"
          id="load-logs-btn"
          onClick={() => {
            setMode('history');
            setReload((value) => value + 1);
          }}
          variant="primary"
        >
          Load
        </Button>
        <ChoiceField
          id="log-count"
          label="Count"
          value={String(count)}
          onChange={(value: string) => {
            setMode('history');
            void configure({ logLimit: Number(value) });
          }}
          options={[100, 200, 300, 400, 500].map(String)}
          width={110}
        />
        <SearchTypeahead
          label="Filter logs"
          onChange={(value: string) => {
            void configure({ logFilter: value });
          }}
          initialValue={filter}
          suggestions={(entries ?? []).flatMap((entry) => [
            entry.outcome,
            entry.method,
            entry.url,
            entry.status,
          ])}
          width={240}
        />
        <Button
          type="button"
          id="live-tail-btn"
          style={{ marginLeft: 'auto' }}
          onClick={() => setMode(tailing ? 'paused' : 'tail')}
          variant="quiet"
          tone={tailing ? 'danger' : 'neutral'}
        >
          {tailing ? 'Stop Tail' : 'Live Tail'}
        </Button>
      </div>
      {minimal && (
        <p id="runtime-logs-notice" style={{ color: 'var(--nkzw-muted)', fontSize: '0.8rem' }}>
          {MINIMAL_RUNTIME_LOGS_NOTICE}
        </p>
      )}
      <div id="log-entries">
        {error ? (
          <p style={{ color: 'var(--nkzw-danger)', fontSize: '0.8rem' }}>
            Failed to load logs: {error}
          </p>
        ) : tailing && visible.length === 0 ? (
          <p style={{ color: 'var(--nkzw-muted)', fontSize: '0.8rem' }}>
            Polling for new events... New logs may take up to 2 minutes to appear.
          </p>
        ) : entries === null ? (
          <p style={{ color: 'var(--nkzw-muted)', fontSize: '0.8rem' }}>Loading logs...</p>
        ) : visible.length === 0 ? (
          <p style={{ color: 'var(--nkzw-muted)', fontSize: '0.8rem' }}>
            No logs found{query ? ' matching filter' : ' for this time range'}. New logs may take up
            to 2 minutes to appear.
          </p>
        ) : (
          visible.map((entry, index) => (
            <LogRow
              key={`${entry.timestamp}:${entry.url}:${entry.status}:${index}`}
              entry={entry}
            />
          ))
        )}
      </div>
    </SectionStack>
  );
}
