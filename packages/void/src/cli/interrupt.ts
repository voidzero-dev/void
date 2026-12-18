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
