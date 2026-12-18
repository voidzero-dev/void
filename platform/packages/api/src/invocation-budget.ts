import { deadline } from '@void/deploy-core/async';
import { R2CallBudget } from './concurrency.ts';

/**
 * What one Worker invocation has left for a piece of work: its time, as a
 * signal that aborts once the time runs out, and its R2 calls. A step that
 * must end sooner, so that what follows it still fits, takes a `share`.
 *
 * A budget ends at a fixed time. A `deadline` aborts the signal then, and
 * reading `signal` after that time aborts it too, since a timer fires late
 * while the isolate is busy. Work that plans ahead, such as whether
 * another attempt still fits, reads `remainingMs()`.
 */
export class InvocationBudget {
  readonly r2: R2CallBudget;
  readonly #controller = new AbortController();
  readonly #endsAt: number;
  readonly #parent: InvocationBudget | undefined;
  readonly #reason: (() => Error) | undefined;

  /**
   * A budget that ends `ms` from now; a non-finite `ms` never ends. Once its
   * time runs out the signal aborts with `reason()`, or a `TimeoutError`.
   */
  constructor(
    ms: number,
    options: { r2?: R2CallBudget; reason?: () => Error; parent?: InvocationBudget } = {},
  ) {
    const { parent } = options;
    this.#parent = parent;
    this.#reason = options.reason;
    this.r2 = options.r2 ?? parent?.r2 ?? new R2CallBudget();
    const own = Date.now() + ms;
    this.#endsAt = parent ? Math.min(own, parent.#endsAt) : own;
    // A parent that ends first aborts this budget with its own reason.
    const timeout = deadline(parent && own >= parent.#endsAt ? Infinity : ms, {
      parent: parent?.signal,
      reason: () => this.#timedOut(),
    });
    if (timeout.aborted) {
      this.#controller.abort(timeout.reason);
    } else {
      timeout.addEventListener('abort', () => this.#controller.abort(timeout.reason), {
        once: true,
      });
    }
  }

  /** Aborts once the budget has ended, or with the budget it is a share of. */
  get signal(): AbortSignal {
    if (!this.#controller.signal.aborted && Date.now() >= this.#endsAt) {
      if (this.#parent && Date.now() >= this.#parent.#endsAt) {
        // Reading it aborts the parent, and this budget with the parent's reason.
        void this.#parent.signal;
      } else {
        this.#controller.abort(this.#timedOut());
      }
    }
    return this.#controller.signal;
  }

  /** How long is left, never below zero; `Infinity` for a budget that never ends. */
  remainingMs(): number {
    return Math.max(0, this.#endsAt - Date.now());
  }

  /**
   * When it ends (epoch ms), or undefined if never, for provisioning calls
   * outside the deploy pipeline that still take a deadline number.
   */
  get endsAt(): number | undefined {
    return Number.isFinite(this.#endsAt) ? this.#endsAt : undefined;
  }

  /**
   * A budget that ends `ms` from now, or with this one if that comes first.
   * It shares this budget's R2 calls. When its own time runs out its signal
   * aborts with `reason()`; when this budget ends first, with this one's reason.
   */
  share(ms: number, reason?: () => Error): InvocationBudget {
    return new InvocationBudget(ms, { parent: this, reason });
  }

  #timedOut(): Error {
    return this.#reason
      ? this.#reason()
      : new DOMException('The operation timed out.', 'TimeoutError');
  }
}

/**
 * What a queued deployment run has left: `uploads` ends when its Worker
 * uploads must, keeping time to compensate, and `cutover`, for custom Durable
 * Object host moves, `DEPLOYMENT_CUTOVER_MS` later.
 */
export type DeploymentRunBudget = Readonly<{
  uploads: InvocationBudget;
  cutover: InvocationBudget;
}>;
