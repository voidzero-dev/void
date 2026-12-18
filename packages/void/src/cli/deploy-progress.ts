import { stripVTControlCharacters } from 'node:util';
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
import { formatWait, pc, spinnerAnimates } from './output.ts';
import { displayWidth, fit } from './text-width.ts';

/**
 * How much of the upload must be measured before its own speed replaces the
 * usual one. A guess: a second smooths over the first requests' setup.
 */
const MEASURED_SPEED_MIN_MS = 1000;
/** How often the spinner's estimate is redrawn. The estimate counts whole seconds, so more often changes nothing. */
const REDRAW_INTERVAL_MS = 1000;
/**
 * Columns the spinner draws around its message: the frame and a space before it, and up to
 * three animated dots after it.
 */
const SPINNER_CHROME_COLUMNS = 6;
/** Below this, a shortened message says too little, so the estimate is dropped first. Arbitrary. */
const MIN_MESSAGE_COLUMNS = 20;

/** How long a finished deploy took, in total and in each phase it ran, in order. */
export type DeployTiming = {
  totalMs: number;
  phases: Array<{ phase: DeployPhase; ms: number }>;
};

export type DeployEstimate = {
  /** Time spent in this deploy's phases so far. */
  elapsedMs: number;
  /** Time left, when every remaining phase has a usual duration. */
  remainingMs?: number;
  /** The current phase has run longer than it usually takes. */
  overdue?: boolean;
  upload?: { doneBytes: number; totalBytes: number; remainingMs?: number };
};

export function formatBytes(bytes: number): string {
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
  private readonly startedAt: number;

  constructor(
    /** The phases this deploy runs, in order. */
    private readonly phases: ReadonlyArray<DeployPhase>,
    private readonly history: Array<DeployRun>,
    private readonly now: () => number = Date.now,
    /** Where `save()` records this deploy; without one, nothing is recorded. */
    private readonly historyKey?: string,
  ) {
    this.startedAt = now();
  }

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
    return new DeployProgress(
      phases.filter((phase) => build || phase !== 'build'),
      readDeployHistory(key),
      Date.now,
      key,
    );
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

  /**
   * How long the deploy has taken since it was tracked, including waits between phases such as
   * another deploy finishing, and how long each phase ran.
   */
  timing(): DeployTiming {
    this.end();
    return {
      totalMs: this.now() - this.startedAt,
      phases: this.phases.flatMap((phase) => {
        const ms = this.measured[phase];
        return ms === undefined ? [] : [{ phase, ms }];
      }),
    };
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
      const running = phase === this.current?.phase;
      if (!running && this.measured[phase] !== undefined) {
        continue;
      }
      if (running && phase === 'upload' && upload?.remainingMs !== undefined) {
        remainingMs += upload.remainingMs;
        continue;
      }
      const usual = this.usual(phase);
      if (usual === undefined) {
        return { elapsedMs, upload };
      }
      const spentMs = running ? currentMs : 0;
      if (spentMs > usual) {
        return { elapsedMs, overdue: true, upload };
      }
      remainingMs += usual - spentMs;
    }
    return { elapsedMs, remainingMs, upload };
  }

  /** Which phase is running, e.g. `3/5`, or nothing between phases. */
  step(): string {
    const index = this.current ? this.phases.indexOf(this.current.phase) : -1;
    return index === -1 ? '' : `${index + 1}/${this.phases.length}`;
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
      parts.push('taking longer than usual', `${formatWait(elapsedMs)} so far`);
    } else if (remainingMs !== undefined) {
      // Never 0% or 100% while the deploy is still running.
      const percent = Math.min(
        99,
        Math.max(1, Math.round((elapsedMs * 100) / (elapsedMs + remainingMs))),
      );
      parts.push(`${percent}%`, `about ${formatWait(remainingMs)} left`);
    } else if (upload?.remainingMs !== undefined) {
      parts.push(`about ${formatWait(upload.remainingMs)} left`);
    } else {
      // Without history there is no estimate, but the time so far shows the deploy is moving.
      parts.push(`${formatWait(elapsedMs)} so far`);
    }
    return parts.length > 0 ? ` · ${parts.join(' · ')}` : '';
  }
}

/**
 * `message` after the running step, e.g. `2/3 Preparing deployment`. Trailing dots are dropped,
 * as a spinner drops them, so step lines printed as lines and as spinner messages match.
 */
export function withDeployStep(progress: DeployProgress | undefined, message: string): string {
  const step = progress?.step();
  const text = message.replace(/\.+$/, '');
  return step ? `${pc.dim(step)} ${text}` : text;
}

/**
 * Fit `step`, `message` and `suffix` on one spinner line of `columns`. A wrapped line is
 * redrawn below itself when the terminal is narrower than the spinner measured, so the message
 * is shortened, then the estimate dropped, rather than wrapped.
 */
export function fitSpinnerLine(
  step: string,
  message: string,
  suffix: string,
  columns: number,
): string {
  const prefix = step ? `${pc.dim(step)} ` : '';
  const room = columns - SPINNER_CHROME_COLUMNS - displayWidth(step ? `${step} ` : '');
  const plain = stripVTControlCharacters(message);
  if (displayWidth(plain) + displayWidth(suffix) <= room) {
    return `${prefix}${message}${suffix}`;
  }
  const messageRoom = room - displayWidth(suffix);
  if (messageRoom >= MIN_MESSAGE_COLUMNS) {
    return `${prefix}${fit(plain, messageRoom)}${suffix}`;
  }
  return `${prefix}${fit(plain, Math.max(1, room))}`;
}

/**
 * Wrap a spinner so every message starts with the deploy's step, e.g. `3/5`, and carries its
 * estimate, redrawn each second while it spins and refit as soon as the terminal resizes. A
 * spinner that prints each message as a line, as in CI, only gets the step.
 */
export function withDeployEstimate(
  s: SpinnerResult,
  progress: DeployProgress,
  animated: boolean = spinnerAnimates(),
  columns: () => number = () => process.stdout.columns || 80,
  /** Emits `resize` when the terminal's width changes. */
  terminal: Pick<NodeJS.EventEmitter, 'on' | 'off'> = process.stdout,
): SpinnerResult {
  let base = '';
  let timer: ReturnType<typeof setInterval> | undefined;
  // Trailing dots would sit before the estimate; the spinner animates its own.
  const show = (msg: string | undefined): string => {
    base = (msg ?? base).replace(/\.+$/, '');
    if (!animated) {
      return withDeployStep(progress, base);
    }
    return fitSpinnerLine(progress.step(), base, progress.suffix(), columns());
  };
  const redraw = () => s.message(show(undefined));
  const stopRedraw = () => {
    clearInterval(timer);
    timer = undefined;
    terminal.off('resize', redraw);
  };
  return {
    start(msg) {
      s.start(show(msg));
      stopRedraw();
      if (animated) {
        timer = setInterval(redraw, REDRAW_INTERVAL_MS);
        timer.unref();
        // Between redraws, the spinner would draw a line wider than a narrowed terminal.
        terminal.on('resize', redraw);
      }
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
