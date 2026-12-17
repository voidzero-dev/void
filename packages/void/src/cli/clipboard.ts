import { execFileSync } from 'node:child_process';

/** Long enough for any clipboard tool to start, short enough that a stuck one can't hang the CLI. */
const CLIPBOARD_WRITE_TIMEOUT_MS = 5000;

function clipboardWriteCommands(): Array<[string, ...Array<string>]> {
  if (process.platform === 'darwin') {
    return [['pbcopy']];
  }
  if (process.platform === 'win32') {
    return [['clip']];
  }
  return [['xclip', '-selection', 'clipboard'], ['wl-copy']];
}

/** Replaces the system clipboard with `text`. Returns false when no clipboard tool succeeded. */
export function writeClipboard(text: string): boolean {
  for (const [command, ...args] of clipboardWriteCommands()) {
    try {
      // xclip and wl-copy keep serving the selection from a background child that inherits
      // their stdio. Piped output would never reach end-of-file, so give them nothing to hold.
      execFileSync(command, args, {
        input: text,
        stdio: ['pipe', 'ignore', 'ignore'],
        timeout: CLIPBOARD_WRITE_TIMEOUT_MS,
      });
      return true;
    } catch {
      // Try the next tool.
    }
  }
  return false;
}
