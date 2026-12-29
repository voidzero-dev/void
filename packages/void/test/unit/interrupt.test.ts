import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { describe, expect, it } from 'vite-plus/test';
import { catchInterrupt, catchStop } from '../../src/cli/interrupt.ts';

const INTERRUPT_MODULE = new URL('../../src/cli/interrupt.ts', import.meta.url).href;

describe('catchInterrupt', () => {
  it('aborts every held scope from one SIGINT listener, and removes it with the last scope', () => {
    const before = process.listeners('SIGINT');
    const outer = catchInterrupt();
    const inner = catchInterrupt();
    const added = process.listeners('SIGINT').filter((listener) => !before.includes(listener));
    expect(added).toHaveLength(1);

    // Call the listener directly: emitting SIGINT would reach the test runner's own handlers.
    (added[0] as () => void)();
    expect(outer.signal.aborted).toBe(true);
    expect(inner.signal.aborted).toBe(true);
    expect((outer.signal.reason as DOMException).name).toBe('AbortError');
    // Work that starts after the interrupt, while the CLI is still stopping, starts cancelled.
    const late = catchInterrupt();
    expect(late.signal.aborted).toBe(true);

    inner[Symbol.dispose]();
    late[Symbol.dispose]();
    outer[Symbol.dispose]();
    expect(process.listeners('SIGINT')).toEqual(before);

    // The next command's work is not cancelled by an earlier interrupt.
    const next = catchInterrupt();
    expect(next.signal.aborted).toBe(false);
    next[Symbol.dispose]();
    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it('does not abort a disposed scope', () => {
    const before = process.listeners('SIGINT');
    const held = catchInterrupt();
    const done = catchInterrupt();
    done[Symbol.dispose]();
    const [listener] = process.listeners('SIGINT').filter((entry) => !before.includes(entry));
    (listener as () => void)();
    expect(held.signal.aborted).toBe(true);
    expect(done.signal.aborted).toBe(false);
    held[Symbol.dispose]();
  });

  it('leaves no listener behind after work that every signal stops', () => {
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
    const before = signals.map((signal) => process.listeners(signal));
    const stop = catchStop();
    expect(signals.map((signal) => process.listenerCount(signal))).toEqual(
      before.map(({ length }) => length + 1),
    );
    stop[Symbol.dispose]();
    expect(signals.map((signal) => process.listeners(signal))).toEqual(before);
  });

  it.skipIf(process.platform === 'win32').each(['SIGTERM', 'SIGHUP'] as const)(
    'lets %s end work that only Ctrl+C cancels',
    async (signal) => {
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `
            const { catchInterrupt } = await import(${JSON.stringify(INTERRUPT_MODULE)});
            catchInterrupt();
            setInterval(() => {}, 1000);
            console.log('ready');
          `,
        ],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      );
      const exited = once(child, 'exit');
      try {
        await once(createInterface({ input: child.stdout }), 'line');
        child.kill(signal);
        expect(await exited).toEqual([null, signal]);
      } finally {
        child.kill('SIGKILL');
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'cancels work on the first Ctrl+C and lets a second one end the process',
    async () => {
      const child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          `
            const { catchInterrupt } = await import(${JSON.stringify(INTERRUPT_MODULE)});
            const interrupt = catchInterrupt();
            interrupt.signal.addEventListener('abort', () => console.log('cancelled'));
            setInterval(() => {}, 1000);
            console.log('ready');
          `,
        ],
        { stdio: ['ignore', 'pipe', 'inherit'] },
      );
      const exited = once(child, 'exit');
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      try {
        expect((await lines.next()).value).toBe('ready');
        child.kill('SIGINT');
        expect((await lines.next()).value).toBe('cancelled');
        // The work ignores the signal and keeps the process alive; the second Ctrl+C ends it.
        child.kill('SIGINT');
        expect(await exited).toEqual([null, 'SIGINT']);
      } finally {
        child.kill('SIGKILL');
      }
    },
  );
});
