import { stripVTControlCharacters } from 'node:util';
import pc from 'picocolors';
import { formatUrl } from './output.ts';

/** Cloudflare's device login prints the code before it opens the browser. */
export function cloudflareDeviceCode(output: string): string | null {
  const plain = stripVTControlCharacters(output);
  return (
    /and enter the code:\s*([A-Za-z0-9-]+)\s/i.exec(plain)?.[1] ??
    /[?&]user_code=([A-Za-z0-9-]+)\s/i.exec(plain)?.[1] ??
    null
  );
}

/** The link the login opens in the browser, which carries the code. */
function cloudflareBrowserLink(output: string): string | null {
  return (
    /(?:Opening a link in your default browser:|Visit this link to authenticate:)\s*(https?:\/\/\S+)\s/i.exec(
      stripVTControlCharacters(output),
    )?.[1] ?? null
  );
}

export function cloudflareVerificationUrl(output: string): string | null {
  return (
    cloudflareBrowserLink(output) ??
    /please visit:\s*(https?:\/\/\S+)\s/i.exec(stripVTControlCharacters(output))?.[1] ??
    null
  );
}

export function printCloudflareLoginLink(url: string): void {
  console.log(`Open this link if your browser did not open: ${formatUrl(url)}`);
}

export function printCloudflareLoginPrompt(code: string | null): void {
  console.log(
    code
      ? `Opening Cloudflare login in your browser. Confirm the code ${pc.blue(code)} in your browser. Press Ctrl+C to cancel.`
      : 'Opening Cloudflare login in your browser. Confirm the code shown in your browser. Press Ctrl+C to cancel.',
  );
}

/** The logger shape `@cloudflare/workers-auth` reports through. */
export type CloudflareAuthLogger = Readonly<{
  debug: (...args: Array<unknown>) => void;
  info: (...args: Array<unknown>) => void;
  log: (...args: Array<unknown>) => void;
  warn: (...args: Array<unknown>) => void;
  error: (...args: Array<unknown>) => void;
}>;

export type CloudflareLoginOutput = Readonly<{
  logger: CloudflareAuthLogger;
  /** Call once the login succeeded: prints the prompt if the device code was never seen. */
  finish: () => void;
  /** What the login reported at warning and error level, for a failure message. */
  problems: () => string;
}>;

function loggedText(args: Array<unknown>): string {
  return args.map((value) => (value instanceof Error ? value.message : String(value))).join(' ');
}

/**
 * Show Void's login prompt instead of the auth library's own messages. The library reports the
 * device code and verification link only through its logger, so they are read from there; its
 * other messages name `cf` commands and stay hidden, apart from problems kept for diagnostics.
 */
export function createCloudflareLoginOutput(): CloudflareLoginOutput {
  let output = '';
  let announcedCode = false;
  let announcedLink = false;
  const problems: Array<string> = [];
  const collect = (...args: Array<unknown>) => {
    // A message ends where the next begins; the parsers expect whitespace after a code or link.
    output = `${output}${loggedText(args)}\n`.slice(-32_768);
    if (!announcedCode) {
      const code = cloudflareDeviceCode(output);
      if (code) {
        announcedCode = true;
        printCloudflareLoginPrompt(code);
      }
    }
    // The verification page is printed first; wait for the link that also carries the code.
    if (!announcedLink) {
      const url = cloudflareBrowserLink(output);
      if (url) {
        announcedLink = true;
        printCloudflareLoginLink(url);
      }
    }
  };
  const problem = (...args: Array<unknown>) => {
    problems.push(loggedText(args));
  };
  return {
    logger: { debug() {}, info: collect, log: collect, warn: problem, error: problem },
    finish: () => {
      if (!announcedCode) {
        printCloudflareLoginPrompt(null);
      }
    },
    problems: () => problems.join('\n'),
  };
}
