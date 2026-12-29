import { chromium, webkit } from 'playwright';
import type { Browser } from 'playwright';

/**
 * An address that Chromium connects to this computer with. As for any other computer on plain HTTP,
 * the browser doesn't say what it loads in `Sec-Fetch-Dest`.
 */
export const OTHER_COMPUTER = '192.0.2.1';

/** Select WebKit for cross-engine Pages regressions; normal CI uses Chromium. */
export function launchPagesBrowser(): Promise<Browser> {
  const browser = process.env.VOID_TEST_BROWSER ?? 'chromium';
  if (browser === 'webkit') {
    return webkit.launch();
  }
  if (browser === 'chromium') {
    return chromium.launch({
      args: [
        '--disable-features=BackForwardCache',
        `--host-resolver-rules=MAP ${OTHER_COMPUTER} 127.0.0.1`,
      ],
    });
  }
  throw new Error(`Unsupported VOID_TEST_BROWSER: ${browser}`);
}
