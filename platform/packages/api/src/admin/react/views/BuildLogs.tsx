/** @jsxImportSource react */

import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { useFateClient, useRefetch } from 'react-fate';
import { isTerminalBuildStatus } from '../../../build-status.ts';
import type { Build } from '../../../types.ts';
import { buildDetailRequest, BuildLogsView, buildLogsRequest } from '../../fate/views.ts';
import { SectionStack } from './SectionStack.tsx';

type LogLine = { seq: number; line: string; stream: string };
export function BuildLogs({ build, path }: { build: Build; path: string }) {
  const fate = useFateClient();
  const [lines, setLines] = useState<Array<LogLine> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pre = useRef<HTMLPreElement>(null);

  const refetch = useRefetch(buildDetailRequest(path));
  // Keep the current cursor and final log tail while Fate updates the build above.
  const syncBuild = useEffectEvent((status: string, terminal: boolean, signal: AbortSignal) => {
    if (!isTerminalBuildStatus(build.status) && (terminal || status !== build.status)) {
      void refetch().catch(() => {
        if (terminal && !signal.aborted) {
          setError('Build details could not be refreshed. Reload to see the final status.');
        }
      });
    }
  });

  useEffect(() => {
    const controller = new AbortController();
    let cursor = 0;
    let polling = false;
    let terminalSince: number | null = null;
    // oxlint-disable-next-line react/set-state-in-effect -- Reset the visible log when replacing the external polling session.
    setLines(null);
    setError(null);

    const pollLogs = async () => {
      if (polling) {
        return;
      }
      const request = buildLogsRequest(build.id, cursor);
      const retained = fate.retain(request, { retention: 'mounted' });
      polling = true;
      try {
        const { buildLogs: ref } = await fate.request(request, {
          mode: 'network-only',
          signal: controller.signal,
        });
        if (!ref) {
          return;
        }
        const { data } = await fate.readView(BuildLogsView, ref);
        if (controller.signal.aborted) {
          return;
        }
        syncBuild(data.status, data.terminal, controller.signal);
        cursor = Math.max(cursor, data.lastSeq);
        setLines((current) => [...(current ?? []), ...data.lines]);
        return data;
      } catch {
        // A later poll can recover from a transient log request failure.
      } finally {
        retained.dispose();
        polling = false;
      }
    };

    const poll = async () => {
      const page = await pollLogs();
      if (!page) {
        return;
      }
      if (!page.terminal) {
        terminalSince = null;
        return;
      }
      if (page.logsComplete === true) {
        clearInterval(timer);
        return;
      }
      if (page.logsComplete === null || page.logsComplete === undefined) {
        clearInterval(timer);
        setError(
          'Final log completion is unavailable. Upgrade the platform runtime to follow the complete log tail.',
        );
        return;
      }
      terminalSince ??= Date.now();
      if (Date.now() - terminalSince >= 2 * 60_000) {
        clearInterval(timer);
        setError(
          'The build finished, but its final logs have not been confirmed. Reload to recover the final log tail.',
        );
      }
    };

    const timer = setInterval(() => void poll(), 2000);
    void poll();
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [build.id, fate]);

  useEffect(() => {
    const element = pre.current;
    if (element && element.scrollHeight - element.scrollTop - element.clientHeight < 40) {
      element.scrollTop = element.scrollHeight;
    }
  }, [lines]);

  return (
    <SectionStack>
      <h2>Build Logs</h2>
      {error && <p role="alert">{error}</p>}
      <pre
        ref={pre}
        id="build-log"
        style={{ minHeight: '120px', maxHeight: '480px', overflowY: 'auto', fontSize: '0.78rem' }}
      >
        {lines === null
          ? 'Loading logs...'
          : lines.length === 0
            ? 'No logs yet.'
            : lines.map((line, index) => (
                <span
                  key={line.seq}
                  style={{ color: line.stream === 'stderr' ? 'var(--nkzw-danger)' : 'inherit' }}
                >
                  {index > 0 && '\n'}
                  {line.line}
                </span>
              ))}
      </pre>
    </SectionStack>
  );
}
