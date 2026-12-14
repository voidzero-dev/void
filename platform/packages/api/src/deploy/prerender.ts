import { resolvePageTtl } from '@void/isr/core';
import { abortable, uploadPool } from '../concurrency.ts';
import type { DeployEvent, DeployManifest } from '../types.ts';

/** Pages prewarmed by one deploy. Each costs a dispatch fetch and an R2 write. */
export const MAX_PRERENDER_PAGES = 1000;
/** A page that has not rendered and been stored by then is skipped. */
export const PRERENDER_PAGE_TIMEOUT_MS = 30_000;
const PRERENDER_CONCURRENCY = 3;
/** Queued runs persist each event, so progress is reported at most this often. */
const PRERENDER_PROGRESS_INTERVAL_MS = 5000;
const SKIPPED_SAMPLE = 10;

export type PrerenderTarget = Readonly<{ pathname: string; ttl: number }>;

/** The listed paths with a positive revalidate TTL, each once. */
export function prerenderTargets(
  manifest: Pick<DeployManifest, 'prerender' | 'pages' | 'revalidate' | 'pathRevalidate'>,
): Array<PrerenderTarget> {
  if (!manifest.prerender?.length || !(manifest.revalidate || manifest.pages?.length)) {
    return [];
  }
  const targets: Array<PrerenderTarget> = [];
  for (const pathname of new Set(manifest.prerender)) {
    const ttl = resolvePageTtl(
      manifest.pages,
      manifest.revalidate,
      manifest.pathRevalidate,
      pathname,
    );
    if (ttl > 0) {
      targets.push({ pathname, ttl });
    }
  }
  return targets;
}

export function prerenderLimitError(
  manifest: Pick<DeployManifest, 'prerender' | 'pages' | 'revalidate' | 'pathRevalidate'>,
): string | null {
  const count = prerenderTargets(manifest).length;
  if (count <= MAX_PRERENDER_PAGES) {
    return null;
  }
  return (
    `This deploy prerenders ${count} ISR pages; the limit is ${MAX_PRERENDER_PAGES}. ` +
    'Return fewer paths from getPrerenderPaths(), or set `export const prerender = false` ' +
    'on some pages so they render on their first request.'
  );
}

/**
 * Renders and stores each target. A page that fails or exceeds
 * PRERENDER_PAGE_TIMEOUT_MS is skipped, and the pages still waiting at
 * `deadline` are skipped, since every page also renders on its first request.
 * Reports progress and one warning that names the skipped pages.
 */
export async function prewarmPages(input: {
  readonly targets: ReadonlyArray<PrerenderTarget>;
  readonly deadline: number | undefined;
  readonly emit: (event: DeployEvent) => void;
  readonly prewarm: (target: PrerenderTarget, signal: AbortSignal) => Promise<void>;
  readonly onSkip?: (
    pathname: string,
    reason: 'error' | 'timeout' | 'deadline',
    err?: unknown,
  ) => void;
  readonly pageTimeoutMs?: number;
}): Promise<void> {
  const { targets, deadline, emit, prewarm } = input;
  const pageTimeoutMs = input.pageTimeoutMs ?? PRERENDER_PAGE_TIMEOUT_MS;
  const runSignal =
    deadline === undefined ? undefined : AbortSignal.timeout(Math.max(0, deadline - Date.now()));
  const timedOut: Array<string> = [];
  const failed: Array<string> = [];
  const failures = new Map<string, string>();
  const unstarted: Array<string> = [];
  let completed = 0;
  let reportedAt = Date.now();

  emit({ event: 'prerender', pages: targets.length });
  await uploadPool(targets, PRERENDER_CONCURRENCY, async (target) => {
    if (runSignal?.aborted) {
      unstarted.push(target.pathname);
      input.onSkip?.(target.pathname, 'deadline');
      return;
    }
    const pageSignal = AbortSignal.timeout(pageTimeoutMs);
    const signal = runSignal ? AbortSignal.any([pageSignal, runSignal]) : pageSignal;
    try {
      await abortable(prewarm(target, signal), signal);
    } catch (err) {
      if (signal.aborted) {
        (pageSignal.aborted ? timedOut : unstarted).push(target.pathname);
        input.onSkip?.(target.pathname, pageSignal.aborted ? 'timeout' : 'deadline', err);
      } else {
        failed.push(target.pathname);
        failures.set(target.pathname, err instanceof Error ? err.message : String(err));
        input.onSkip?.(target.pathname, 'error', err);
      }
    }
    completed++;
    if (completed < targets.length && Date.now() - reportedAt >= PRERENDER_PROGRESS_INTERVAL_MS) {
      reportedAt = Date.now();
      emit({ event: 'prerender', pages: targets.length, completed });
    }
  });

  const warning = skippedWarning(
    timedOut,
    failed.map((pathname) => `${pathname}: ${failures.get(pathname)}`),
    unstarted,
    pageTimeoutMs,
  );
  if (warning) {
    emit({ event: 'prerender_warning', message: warning });
  }
  emit({ event: 'prerender_done' });
}

function skippedWarning(
  timedOut: ReadonlyArray<string>,
  failed: ReadonlyArray<string>,
  unstarted: ReadonlyArray<string>,
  pageTimeoutMs: number,
): string | null {
  const parts: Array<string> = [];
  if (timedOut.length > 0) {
    parts.push(
      `${pageCount(timedOut)} took longer than ${pageTimeoutMs / 1000}s (${sample(timedOut)})`,
    );
  }
  if (failed.length > 0) {
    parts.push(`${pageCount(failed)} failed (${sample(failed)})`);
  }
  if (unstarted.length > 0) {
    parts.push(`${pageCount(unstarted)} ran out of deploy time (${sample(unstarted)})`);
  }
  if (parts.length === 0) {
    return null;
  }
  return `Skipped prerendering: ${parts.join('; ')}. These pages render on their first request.`;
}

function pageCount(paths: ReadonlyArray<string>): string {
  return `${paths.length} page${paths.length === 1 ? '' : 's'}`;
}

function sample(paths: ReadonlyArray<string>): string {
  const more = paths.length - SKIPPED_SAMPLE;
  return paths.slice(0, SKIPPED_SAMPLE).join(', ') + (more > 0 ? ` and ${more} more` : '');
}
