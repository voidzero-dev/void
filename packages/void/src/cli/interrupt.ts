/** Work the CLI cancels on Ctrl+C rather than ending the process. Dispose it when the work ends. */
export type InterruptScope = Disposable & {
  /** Aborts with an `AbortError` on the first SIGINT while any scope is held. */
  readonly signal: AbortSignal;
};

const scopes = new Set<AbortController>();
let interrupted = false;

function interrupt(): void {
  interrupted = true;
  for (const scope of scopes) {
    scope.abort();
  }
}

/**
 * The CLI's one SIGINT listener. While any scope is held, the first SIGINT
 * aborts every held scope's signal instead of ending the process; the
 * listener is installed `once`, so a second SIGINT ends the process as usual.
 * Once the last scope is disposed, SIGINT ends the process again and the next
 * scope starts uninterrupted.
 */
export function catchInterrupt(): InterruptScope {
  if (scopes.size === 0) {
    interrupted = false;
    process.once('SIGINT', interrupt);
  }
  const scope = new AbortController();
  if (interrupted) {
    scope.abort();
  }
  scopes.add(scope);
  return {
    signal: scope.signal,
    [Symbol.dispose]() {
      scopes.delete(scope);
      if (scopes.size === 0) {
        process.removeListener('SIGINT', interrupt);
      }
    },
  };
}

/** What a cancelled CI job and a closed terminal send. */
const STOP_SIGNALS = ['SIGTERM', 'SIGHUP'] as const;

/**
 * `catchInterrupt` for work that has to undo something before the process ends, so SIGTERM and SIGHUP
 * abort it too. A closed terminal can send SIGHUP more than once, and CI sends SIGTERM after SIGINT, so
 * these never end the process while the scope is held. A second Ctrl+C does.
 *
 * A write to a closed terminal fails, which would end the process as well, often before SIGHUP
 * arrives. So a failed write also only aborts.
 */
export function catchStop(): InterruptScope {
  const interrupt = catchInterrupt();
  const stop = new AbortController();
  const abort = () => stop.abort();
  const outputs = [process.stdout, process.stderr];
  for (const signal of STOP_SIGNALS) {
    process.on(signal, abort);
  }
  for (const output of outputs) {
    output.on('error', abort);
  }
  return {
    signal: AbortSignal.any([interrupt.signal, stop.signal]),
    [Symbol.dispose]() {
      for (const signal of STOP_SIGNALS) {
        process.removeListener(signal, abort);
      }
      for (const output of outputs) {
        output.removeListener('error', abort);
      }
      interrupt[Symbol.dispose]();
    },
  };
}
