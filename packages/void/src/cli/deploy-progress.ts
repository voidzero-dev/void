import type { SpinnerResult } from '@voidzero-dev/vite-plus-prompts';
import { resolve } from 'pathslash';
import type { DeployPhase, DeployRun } from './deploy-timings.ts';
import {
  CLOUDFLARE_DEPLOY_PHASES,
  PLATFORM_DEPLOY_PHASES,
  readDeployHistory,
  recordDeployRun,
  usualDuration,
  usualUploadSpeed,
} from './deploy-timings.ts';
import { formatWait, spinnerAnimates } from './output.ts';

/**
 * How much of the upload must be measured before its own speed replaces the
 * usual one. A guess: a second smooths over the first requests' setup.
 */
const MEASURED_SPEED_MIN_MS = 1000;
/** How often the spinner's estimate is redrawn. Matches the spinner's own timer. */
const REDRAW_INTERVAL_MS = 1000;

export type DeployEstimate = {
  /** Time spent in this deploy's phases so far. */
  elapsedMs: number;
  /** Time left, when every remaining phase has a usual duration. */
  remainingMs?: number;
  /** The current phase has run longer than it usually takes. */
  overdue?: boolean;
  upload?: { doneBytes: number; totalBytes: number; remainingMs?: number };
};

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) {
    // A started upload never reads as 0 KB, but one yet to start does.
    return `${bytes === 0 ? 0 : Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Tracks which phase of a deploy is running and estimates the time left from
 * the project's recent deploys and the upload's measured speed.
 */
export class DeployProgress {
  private readonly measured: Partial<Record<DeployPhase, number>> = {};
  private current: { phase: DeployPhase; startedAt: number } | undefined;
  private upload: { doneBytes: number; totalBytes: number; startedAt: number } | undefined;
  private uploadedBytes = 0;
  private uploadMs = 0;
  private historyKey: string | undefined;

  constructor(
    /** The phases this deploy runs, in order. */
    private readonly phases: ReadonlyArray<DeployPhase>,
    private readonly history: Array<DeployRun>,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Track a managed deploy of `projectId` on the platform at `apiUrl`, estimated from that
   * project's recent deploys. Without a build, the build phase is left out.
   */
  static forProject(
    apiUrl: string,
    projectId: string,
    { build }: { build: boolean },
  ): DeployProgress {
    return DeployProgress.withHistory(`${apiUrl}#${projectId}`, PLATFORM_DEPLOY_PHASES, build);
  }

  /**
   * Track a native Cloudflare deploy of the project in `root`. Its time depends on the
   * checkout, so the folder keys its history rather than the account or Worker.
   */
  static forCloudflare(root: string, { build }: { build: boolean }): DeployProgress {
    return DeployProgress.withHistory(
      `cloudflare:${resolve(root)}`,
      CLOUDFLARE_DEPLOY_PHASES,
      build,
    );
  }

  private static withHistory(
    key: string,
    phases: ReadonlyArray<DeployPhase>,
    build: boolean,
  ): DeployProgress {
    const progress = new DeployProgress(
      phases.filter((phase) => build || phase !== 'build'),
      readDeployHistory(key),
    );
    progress.historyKey = key;
    return progress;
  }

  /** Add this finished deploy to the project's history. Never throws. */
  save(): void {
    if (this.historyKey) {
      recordDeployRun(this.historyKey, this.run());
    }
  }

  /** How long `phase` usually takes for this project. */
  usual(phase: DeployPhase): number | undefined {
    return usualDuration(this.history, phase);
  }

  /** End the current phase, if any, and start `phase`. */
  start(phase: DeployPhase): void {
    this.end();
    this.current = { phase, startedAt: this.now() };
  }

  /** End the current phase. */
  end(): void {
    if (!this.current) {
      return;
    }
    const { phase, startedAt } = this.current;
    this.measured[phase] = (this.measured[phase] ?? 0) + (this.now() - startedAt);
    this.current = undefined;
    this.endUploadBatch();
  }

  private endUploadBatch(): void {
    if (this.upload) {
      this.uploadedBytes += this.upload.doneBytes;
      this.uploadMs += this.now() - this.upload.startedAt;
      this.upload = undefined;
    }
  }

  /** Start sending one batch of `totalBytes`, e.g. the Worker modules, then the assets. */
  startUploadBatch(totalBytes: number): void {
    if (this.current?.phase !== 'upload') {
      return;
    }
    this.endUploadBatch();
    this.upload = { doneBytes: 0, totalBytes, startedAt: this.now() };
  }

  /** Count `bytes` more of the current batch as sent. */
  uploaded(bytes: number): void {
    if (this.upload) {
      this.upload.doneBytes += bytes;
    }
  }

  /** The finished deploy, for the history. */
  run(): DeployRun {
    this.end();
    const speed =
      this.uploadMs >= MEASURED_SPEED_MIN_MS ? (this.uploadedBytes * 1000) / this.uploadMs : 0;
    return {
      at: this.now(),
      phases: { ...this.measured },
      ...(speed > 0 && { uploadBytesPerSecond: Math.round(speed) }),
    };
  }

  private uploadEstimate(): DeployEstimate['upload'] {
    if (!this.upload) {
      return undefined;
    }
    const { doneBytes, totalBytes, startedAt } = this.upload;
    const spentMs = this.now() - startedAt;
    const speed =
      spentMs >= MEASURED_SPEED_MIN_MS && doneBytes > 0
        ? (doneBytes * 1000) / spentMs
        : usualUploadSpeed(this.history);
    return {
      doneBytes,
      totalBytes,
      ...(speed && { remainingMs: ((totalBytes - doneBytes) * 1000) / speed }),
    };
  }

  estimate(): DeployEstimate {
    const now = this.now();
    const currentMs = this.current ? now - this.current.startedAt : 0;
    const elapsedMs = Object.values(this.measured).reduce((total, ms) => total + ms, 0) + currentMs;
    const upload = this.uploadEstimate();
    let remainingMs = 0;
    for (const phase of this.phases) {
      if (this.measured[phase] !== undefined && phase !== this.current?.phase) {
        continue;
      }
      if (phase === this.current?.phase) {
        if (phase === 'upload' && upload?.remainingMs !== undefined) {
          remainingMs += upload.remainingMs;
          continue;
        }
        const usual = this.usual(phase);
        if (usual === undefined) {
          return { elapsedMs, upload };
        }
        if (currentMs > usual) {
          return { elapsedMs, overdue: true, upload };
        }
        remainingMs += usual - currentMs;
        continue;
      }
      const usual = this.usual(phase);
      if (usual === undefined) {
        return { elapsedMs, upload };
      }
      remainingMs += usual;
    }
    return { elapsedMs, remainingMs, upload };
  }

  /** What the spinner adds to its message, e.g. ` · 38% · about 50s left`. */
  suffix(): string {
    // Between phases, e.g. while waiting out another deploy, there is nothing to estimate.
    if (!this.current) {
      return '';
    }
    const { elapsedMs, remainingMs, overdue, upload } = this.estimate();
    const parts: Array<string> = [];
    if (upload && upload.totalBytes > 0) {
      parts.push(`${formatBytes(upload.doneBytes)} of ${formatBytes(upload.totalBytes)}`);
    }
    if (overdue) {
      parts.push('taking longer than usual');
    } else if (remainingMs !== undefined) {
      // Never 0% or 100% while the deploy is still running.
      const percent = Math.min(
        99,
        Math.max(1, Math.round((elapsedMs * 100) / (elapsedMs + remainingMs))),
      );
      parts.push(`${percent}%`, `about ${formatWait(remainingMs)} left`);
    } else if (upload?.remainingMs !== undefined) {
      parts.push(`about ${formatWait(upload.remainingMs)} left`);
    }
    return parts.length > 0 ? ` · ${parts.join(' · ')}` : '';
  }
}

/**
 * Wrap a spinner so every message carries the deploy's estimate, redrawn each
 * second while it spins. A spinner that prints each message as a line, as in
 * CI, is returned as it is.
 */
export function withDeployEstimate(
  s: SpinnerResult,
  progress: DeployProgress,
  animated: boolean = spinnerAnimates(),
): SpinnerResult {
  if (!animated) {
    return s;
  }
  let base = '';
  let timer: ReturnType<typeof setInterval> | undefined;
  // Trailing dots would sit before the estimate; the spinner animates its own.
  const show = (msg: string | undefined): string => {
    base = (msg ?? base).replace(/\.+$/, '');
    return `${base}${progress.suffix()}`;
  };
  const stopRedraw = () => {
    clearInterval(timer);
    timer = undefined;
  };
  return {
    start(msg) {
      s.start(show(msg));
      stopRedraw();
      timer = setInterval(() => s.message(show(undefined)), REDRAW_INTERVAL_MS);
      timer.unref();
    },
    message(msg) {
      s.message(show(msg));
    },
    stop(msg) {
      stopRedraw();
      s.stop(msg);
    },
    cancel(msg) {
      stopRedraw();
      s.cancel(msg);
    },
    error(msg) {
      stopRedraw();
      s.error(msg);
    },
    clear() {
      stopRedraw();
      s.clear();
    },
    pause() {
      s.pause();
    },
    resume(msg) {
      s.resume(msg === undefined ? undefined : show(msg));
    },
    get isCancelled() {
      return s.isCancelled;
    },
  };
}
