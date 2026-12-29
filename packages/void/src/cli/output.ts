import type { Writable } from 'node:stream';
import { stripVTControlCharacters } from 'node:util';
import {
  isCI,
  log as promptsLog,
  note as promptsNote,
  outro,
  settings,
  spinner,
} from '@voidzero-dev/vite-plus-prompts';
import type { SpinnerOptions, SpinnerResult } from '@voidzero-dev/vite-plus-prompts';
import pc from 'picocolors';
import terminalLink from 'terminal-link';
import { Buffer } from './node-buffer.ts';

export { pc };

/**
 * The prompt library's `log`, printed above a running spinner rather than over its line. Errors
 * go to stderr unless a caller picks another output. Commands import this one; lint rejects
 * `log` from `@voidzero-dev/vite-plus-prompts` elsewhere.
 */
export const log: typeof promptsLog = {
  message: (...args) => printAboveSpinner(() => promptsLog.message(...args)),
  info: (...args) => printAboveSpinner(() => promptsLog.info(...args)),
  success: (...args) => printAboveSpinner(() => promptsLog.success(...args)),
  step: (...args) => printAboveSpinner(() => promptsLog.step(...args)),
  warn: (...args) => printAboveSpinner(() => promptsLog.warn(...args)),
  warning: (...args) => printAboveSpinner(() => promptsLog.warning(...args)),
  error: (message, options) =>
    printAboveSpinner(() => promptsLog.error(message, { output: process.stderr, ...options })),
};

/** Keep the destination visible when the terminal cannot render a named hyperlink. */
export function formatLink(text: string, url: string): string {
  return terminalLink(text, sanitizeTerminalText(url), {
    fallback: (label, href) => (label === href ? label : `${label}: ${href}`),
  });
}

/** Link a displayed URL without duplicating it in unsupported terminals or redirected output. */
export function formatUrl(url: string): string {
  const text = sanitizeTerminalText(url);
  return formatLink(text, text);
}

/** Complete an action with the same spacing, checkmark, and color on every target. */
export function printSuccess(message: string): void {
  // Remove nested styles so a blue URL or dim hint cannot override the success color.
  outro(`\n${pc.green(`✓ ${stripVTControlCharacters(message)}`)}`, { withGuide: false });
}

/**
 * Something a command finished, with a green check: a step as it completes, or a line of
 * the closing summary before `printSuccess`. Lines after the first are indented under it.
 */
export function printDone(message: string | Array<string>): void {
  log.message(message, { symbol: pc.green('✓') });
}

/**
 * Show each `command` in backticks in blue, as commands appear elsewhere in the CLI. Without
 * color the backticks stay, so the command still stands out from the sentence around it.
 */
export function highlightCommands(text: string): string {
  return pc.isColorSupported
    ? text.replaceAll(/`([^`\n]+)`/g, (_, command: string) => pc.blue(command))
    : text;
}

/**
 * An output for `log` that never inserts line breaks, so a command or path the user copies stays
 * intact. The terminal still wraps the display. The 2 extra columns are the symbol and the space
 * the renderer prints before the message.
 */
export function unwrappedOutput(
  message: string,
  stream: Pick<Writable, 'write'> = process.stdout,
): Writable {
  // oxlint-disable-next-line quality/no-chained-type-assertions -- The prompt renderer only reads columns and calls write on this adapter.
  return {
    columns: Buffer.byteLength(message) + 2,
    write: (chunk: string) => stream.write(chunk),
  } as unknown as Writable;
}

/**
 * A command to run next, with what it's for. Print it below a box instead of in it: the box breaks
 * lines, and the first line of a command can be another valid command.
 */
export function printCommand(purpose: string, command: string): void {
  const line = `${purpose}: ${command}`;
  log.info(line, { output: unwrappedOutput(line) });
}

/** Something the user should do next, listed in a command's closing summary. */
export function printNextStep(message: string, { wrap = true }: { wrap?: boolean } = {}): void {
  // Let the terminal wrap the display without inserting newlines into a
  // command the user needs to paste into their shell.
  log.message(message, {
    symbol: pc.blue('→'),
    output: wrap ? undefined : unwrappedOutput(message),
  });
}

export function formatCount(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** `formatCount` with the number in bold, for a count the reader scans for. */
export function formatCountBold(count: number, singular: string, plural = `${singular}s`): string {
  return `${pc.bold(String(count))} ${count === 1 ? singular : plural}`;
}

/** How long a step took, in the form `vp create` prints: "215ms", "2.4s" or "12s". */
export function formatDuration(durationMs: number): string {
  const ms = Math.round(durationMs);
  if (ms < 1000) {
    return `${Math.max(1, ms)}ms`;
  }
  const tenths = Math.round(ms / 100);
  return tenths < 100 ? `${(tenths / 10).toFixed(1)}s` : `${Math.round(ms / 1000)}s`;
}

/** A wait a person reads at a glance: `45s`, `3 min`, `1 h 5 min`. */
export function formatWait(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) {
    return `${Math.max(1, Math.round(ms / 1000))}s`;
  }
  if (minutes < 60) {
    return `${minutes} min`;
  }
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** Keep recovery commands on the same CLI when using the local checkout launcher. */
export function cliCommandName(): 'void' | 'void-dev' {
  const entryName = process.argv[1]?.split(/[\\/]/).at(-1);
  return entryName === 'void-dev' || entryName === 'void-dev.cmd' ? 'void-dev' : 'void';
}

/** The terminal spinner currently drawing on the last line, if any. */
let activeSpinner: SpinnerResult | undefined;

/**
 * Print persistent output while a spinner may be drawing on the current line. The spinner is
 * cleared first and redrawn below the output, so neither overwrites the other.
 */
function printAboveSpinner(print: () => void): void {
  const current = activeSpinner;
  if (!current) {
    print();
    return;
  }
  current.pause();
  try {
    print();
  } finally {
    current.resume();
  }
}

/** Record which spinner is drawing so `printAboveSpinner` can move it out of the way. */
function trackActiveSpinner(inner: SpinnerResult): SpinnerResult {
  const release = () => {
    if (activeSpinner === tracked) {
      activeSpinner = undefined;
    }
  };
  const tracked: SpinnerResult = {
    start(msg) {
      inner.start(msg);
      activeSpinner = tracked;
    },
    stop(msg) {
      release();
      inner.stop(msg);
    },
    cancel(msg) {
      release();
      inner.cancel(msg);
    },
    error(msg) {
      release();
      inner.error(msg);
    },
    clear() {
      release();
      inner.clear();
    },
    message(msg) {
      inner.message(msg);
    },
    pause() {
      inner.pause();
    },
    resume(msg) {
      inner.resume(msg);
    },
    get isCancelled() {
      return inner.isCancelled;
    },
  };
  return tracked;
}

/**
 * Whether `createSpinner` draws an animated spinner that redraws its line. Otherwise each new
 * message is printed as its own line, so a message that changes every second would flood the log.
 */
export function spinnerAnimates(isTerminal: boolean = process.stdout.isTTY === true): boolean {
  const accessible =
    settings?.accessible ?? ![undefined, '', '0', 'false'].includes(process.env.ACCESSIBLE);
  return !isCI() && isTerminal && !accessible;
}

/** Keep phase updates visible in static progress output, including redirected terminals. */
export function createSpinner(
  options?: Pick<SpinnerOptions, 'onCancel' | 'indicator' | 'cancelMessage'>,
  isTerminal: boolean = process.stdout.isTTY === true,
): SpinnerResult {
  if (spinnerAnimates(isTerminal)) {
    return trackActiveSpinner(spinner(options));
  }

  let currentMessage = '';
  let cancelled = false;
  return {
    start(msg = '') {
      currentMessage = msg;
      cancelled = false;
      if (msg) {
        log.step(msg);
      }
    },
    stop(msg = '') {
      if (msg) {
        log.info(msg);
      }
    },
    message(msg = '') {
      if (msg && msg !== currentMessage) {
        currentMessage = msg;
        log.step(msg);
      }
    },
    // A finished step stays on stdout with its step line, where a terminal spinner draws it.
    cancel(msg = '') {
      cancelled = true;
      if (msg) {
        // The red ■ that a cancelled spinner leaves in a terminal.
        log.error(msg, { output: process.stdout });
      }
    },
    error(msg = '') {
      if (msg) {
        log.error(msg, { output: process.stdout });
      }
    },
    pause() {},
    resume(msg = '') {
      this.message(msg);
    },
    clear() {},
    get isCancelled() {
      return cancelled;
    },
  };
}

/** The URL as the box title shows it: whole, or its longest start cut with "…". */
function shownUrl(chunk: string, url: string): string | undefined {
  if (chunk.includes(url)) {
    return url;
  }
  const plain = stripVTControlCharacters(chunk);
  for (let end = url.length - 1; end > 0; end--) {
    const label = `${url.slice(0, end)}…`;
    if (plain.includes(label)) {
      return label;
    }
  }
  return undefined;
}

/** Narrowest terminal the shared box renderer can draw a note in, guide bar included. */
const MIN_NOTE_COLUMNS = 6;

/**
 * The shared box renderer throws when the terminal is narrower than its smallest box (a 0x0 pty
 * reports 0 columns). Treat a non-positive width as unknown, like `stdout.columns || 80` elsewhere
 * in the CLI, and draw tiny terminals at the narrowest width the box supports.
 */
export function note(...args: Parameters<typeof promptsNote>): void {
  const [message, title, opts] = args;
  const plainTitle = title && sanitizeTerminalText(stripVTControlCharacters(title));
  const urlTitle = plainTitle && /^https?:\/\/\S+$/.test(plainTitle) ? plainTitle : undefined;
  // Native macOS Terminal recognizes URLs by whitespace boundaries.
  const boxedTitle = urlTitle ? ` ${urlTitle} ` : title;
  const output = opts?.output ?? process.stdout;
  const columns = (output as { columns?: unknown }).columns;
  const needsWidthFallback = typeof columns === 'number' && columns < MIN_NOTE_COLUMNS;
  if (!urlTitle && !needsWidthFallback) {
    promptsNote(...args);
    return;
  }
  // The box renderer only reads `columns` and calls `write()`.
  let header = true;
  // oxlint-disable-next-line quality/no-chained-type-assertions -- The prompt renderer only reads columns and calls write on this adapter.
  const sized = {
    columns: needsWidthFallback ? (columns > 0 ? MIN_NOTE_COLUMNS : 80) : columns,
    write(chunk: string) {
      // Insert the link after layout: the renderer counts OSC 8 destinations
      // toward the title width and can otherwise truncate a URL that fits.
      if (header && urlTitle) {
        const label = shownUrl(chunk, urlTitle);
        if (label) {
          chunk = chunk.replace(label, () =>
            pc.blue(terminalLink(label, urlTitle, { fallback: false })),
          );
        }
      }
      header = false;
      return output.write(chunk);
    },
  } as unknown as Writable;
  promptsNote(message, boxedTitle, { ...opts, output: sized });
}

export function sectionTitle(title: string): string {
  return pc.reset(pc.blue(title));
}

export function categoryTitle(title: string): string {
  return pc.reset(pc.bold(title));
}

export function dim(text: string): string {
  return pc.dim(text);
}

export function tablePrefix(): string {
  return `${pc.gray('│')}  `;
}

/** Strip terminal control characters from text received from a platform. */
export function sanitizeTerminalText(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replaceAll(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
}

/** Text from a model or a user: no escape sequences, one line. */
export function cleanLine(value: unknown): string {
  return sanitizeTerminalText(stripVTControlCharacters(String(value ?? '')));
}

/** Text from a model that may span lines: keeps line breaks, drops every other control. */
export function cleanBlock(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return stripVTControlCharacters(text ?? '')
    .split('\n')
    .map(sanitizeTerminalText)
    .join('\n');
}

export function helpLine(command: string, description: string): string {
  return `${pc.reset(command.padEnd(34))} ${pc.dim(description)}`;
}

/**
 * Ensure a timestamp string will be parsed as UTC by `new Date()`.
 * DB timestamps lack timezone info — appends 'Z' only when no
 * existing indicator (Z, z, or numeric offset) is present.
 */
export function ensureUtc(s: string): string {
  const last = s.at(-1);
  if (last === 'Z' || last === 'z') {
    return s;
  }
  if (s.includes('+', 10)) {
    return s;
  }
  if (s.lastIndexOf('-') > 9) {
    return s;
  }
  return s + 'Z';
}

export function formatRelativeTime(iso: string): string {
  const diffMs = Date.now() - new Date(ensureUtc(iso)).getTime();
  if (diffMs < 60_000) {
    return 'just now';
  }
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${hours}h ago`;
  }
  return `${Math.floor(hours / 24)}d ago`;
}

export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Stack frames of an error a Worker reported, one line per frame. The log or
 * exception line already shows `Name: message`, so a leading copy of that
 * header is dropped; Workers send stacks both with and without it.
 */
export function errorStackFrames(error: unknown): Array<string> {
  if (!error || typeof error !== 'object') {
    return [];
  }
  const { name, message, stack } = error as { name?: unknown; message?: unknown; stack?: unknown };
  if (typeof stack !== 'string') {
    return [];
  }
  const header = message ? `${String(name)}: ${String(message)}` : String(name);
  const frames =
    stack === header
      ? ''
      : stack.startsWith(`${header}\n`)
        ? stack.slice(header.length + 1)
        : stack;
  return frames.trimEnd() ? frames.trimEnd().split('\n') : [];
}
