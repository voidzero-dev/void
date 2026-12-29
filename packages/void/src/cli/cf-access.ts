import { spawnSync } from 'node:child_process';
import { cfAccessHeaders } from '../shared/cf-access.ts';
import { printAboveSpinner } from './active-spinner.ts';
import { discardResponse } from './discard-response.ts';
import { readKeyringPassword, writeKeyringPassword } from './keyring.ts';
import { Buffer } from './node-buffer.ts';
import { normalizePlatformApiUrl, platformCredentialAccount } from './platform-registry.ts';

const ACCESS_KEYRING_SERVICE = 'dev.void.cli.access';
export const COMPANY_ACCESS_GUIDE =
  'https://void.cloud/guide/platform/installation/maintenance#company-access';
const serviceTokenHint = (origin: string) =>
  `or set VOID_ACCESS_CREDENTIALS with an entry for ${origin}. See ${COMPANY_ACCESS_GUIDE}`;
const keyringTokens = new Map<string, string | null>();

export function usableToken(token: string): boolean {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')) as {
      exp?: unknown;
    };
    return typeof payload.exp === 'number' && payload.exp > Date.now() / 1000 + 60;
  } catch {
    return false;
  }
}

function readOriginCredentials(raw: string): Record<string, unknown> {
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('platform: VOID_ACCESS_CREDENTIALS must contain an origin-keyed JSON object.');
  }
  return parsed as Record<string, unknown>;
}

function rememberOriginToken(origin: string, token: string): void {
  const raw = process.env.VOID_ACCESS_CREDENTIALS;
  process.env.VOID_ACCESS_CREDENTIALS = JSON.stringify({
    ...(raw ? readOriginCredentials(raw) : {}),
    [origin]: { CF_ACCESS_TOKEN: token },
  });
}

export function isCloudflareAccessChallenge(response: Response): boolean {
  const location = response.headers.get('Location');
  if (!location || response.status < 300 || response.status >= 400) {
    return false;
  }
  try {
    const target = new URL(location);
    return (
      target.protocol === 'https:' &&
      !target.username &&
      !target.password &&
      /^[a-z0-9-]+\.cloudflareaccess\.com$/.test(target.hostname) &&
      target.pathname.startsWith('/cdn-cgi/access/login')
    );
  } catch {
    return false;
  }
}

function readSavedToken(origin: string): string | null {
  const known = keyringTokens.get(origin);
  if (known !== undefined) {
    return known;
  }
  if (keyringTokens.size >= 64) {
    const oldest = keyringTokens.keys().next();
    if (!oldest.done) {
      keyringTokens.delete(oldest.value);
    }
  }
  let saved: string | null = null;
  try {
    saved = readKeyringPassword(ACCESS_KEYRING_SERVICE, platformCredentialAccount(origin));
  } catch {
    // The keychain is optional here: an unreadable entry means signing in again.
  }
  keyringTokens.set(origin, saved);
  return saved;
}

const NO_TOKENS: ReadonlySet<string> = new Set();

/** The browser sign-ins of this process by origin, with `null` for one that did not finish. */
const browserSignIns = new Map<string, string | null>();

/** The user pressed Ctrl+C in the browser sign-in, so the whole command must stop. */
export class PlatformSignInCancelledError extends Error {
  constructor() {
    super('platform: Cancelled.');
    this.name = 'PlatformSignInCancelledError';
  }
}

/**
 * The Access credentials that can be sent to `origin` now: a service token, or a saved sign-in that
 * has not expired and is not in `rejectedTokens`. Never signs in, so a platform that no longer uses
 * Access needs no new sign-in.
 */
export function readPlatformAccessHeaders(
  origin: string,
  rejectedTokens: ReadonlySet<string> = NO_TOKENS,
): Record<string, string> {
  if (!origin.startsWith('https://')) {
    return {};
  }
  const headers = cfAccessHeaders(process.env, origin);
  const usable = (token: string | null | undefined): token is string =>
    !!token && usableToken(token) && !rejectedTokens.has(token);
  if (headers['CF-Access-Client-Id'] || usable(headers['cf-access-token'])) {
    return headers;
  }
  const saved = readSavedToken(origin);
  if (!usable(saved)) {
    return {};
  }
  rememberOriginToken(origin, saved);
  return cfAccessHeaders(process.env, origin);
}

/**
 * Signs in to the Access application of `origin`, with the first of these that is not in
 * `rejectedTokens`: the saved sign-in, the one that `cloudflared` has in its cache, and a new one
 * from the browser. Opens the browser only in a terminal, and once for each origin while the command
 * runs, unless that sign-in expired.
 */
function signInToAccess(origin: string, rejectedTokens: ReadonlySet<string>): string {
  if (!origin.startsWith('https://')) {
    throw new Error(
      `platform: Cloudflare Access protects ${origin}, and its sign-in needs HTTPS. Use the https:// address.`,
    );
  }
  const saved = readPlatformAccessHeaders(origin, rejectedTokens)['cf-access-token'];
  if (saved) {
    return saved;
  }
  let installed = true;
  const readCloudflaredToken = () => {
    const token = runCloudflared(['access', 'token', `-app=${origin}`]);
    installed = token !== undefined;
    return token && usableToken(token) && !rejectedTokens.has(token) ? token : null;
  };
  let token = readCloudflaredToken();
  const newSignIn = browserSignIns.get(origin);
  const signedIn = !!newSignIn && usableToken(newSignIn);
  if (!token && installed && canSignIn() && !signedIn && newSignIn !== null) {
    browserSignIns.set(origin, null);
    runCloudflaredLogin(origin);
    token = readCloudflaredToken();
    browserSignIns.set(origin, token);
  }
  if (token === null) {
    if (signedIn) {
      throw new Error(
        `platform: Cloudflare Access rejected the new sign-in for ${origin}. Check that an Access policy allows your account.`,
      );
    }
    if (browserSignIns.has(origin)) {
      throw new Error(
        `platform: The Cloudflare Access sign-in for ${origin} failed. Run this command again to sign in, ${serviceTokenHint(origin)}`,
      );
    }
    throw new Error(
      `platform: Cloudflare Access ${rejectedTokens.size > 0 ? 'rejected the saved sign-in' : 'requires a sign-in'} for ${origin}. ${
        installed
          ? 'Run this command in a terminal to sign in'
          : 'Install cloudflared and run this command in a terminal'
      }, ${serviceTokenHint(origin)}`,
    );
  }
  rememberOriginToken(origin, token);
  keyringTokens.set(origin, token);
  // Keychain failure keeps the credential only in process memory, never in a plaintext file.
  writeKeyringPassword(ACCESS_KEYRING_SERVICE, platformCredentialAccount(origin), token);
  return token;
}

/**
 * Signs in to the Access application of `apiUrl` if there is no usable sign-in. Does nothing if
 * there never was one, unless `required`. Called for a selected origin, never for a redirect
 * destination.
 */
export function ensurePlatformAccessToken(apiUrl: string, required = false): void {
  const origin = normalizePlatformApiUrl(apiUrl);
  if (!origin.startsWith('https://')) {
    return;
  }
  if (Object.keys(readPlatformAccessHeaders(origin)).length > 0) {
    return;
  }
  const hasExpiredSignIn =
    !!cfAccessHeaders(process.env, origin)['cf-access-token'] || !!readSavedToken(origin);
  if (required || hasExpiredSignIn) {
    signInToAccess(origin, NO_TOKENS);
  }
}

/**
 * Repeats a request that got the Access login, with each sign-in of `signInToAccess()` until Access
 * accepts one. Access answered instead of the platform, so the request had no effect yet. `send` must
 * read the credentials again, and must not follow redirects.
 */
export async function retryWithAccessSignIn(
  apiUrl: string,
  rejectedToken: string | undefined,
  send: () => Promise<Response>,
): Promise<Response> {
  const origin = normalizePlatformApiUrl(apiUrl);
  const rejectedTokens = new Set(rejectedToken ? [rejectedToken] : []);
  for (;;) {
    const token = signInToAccess(origin, rejectedTokens);
    const response = await send();
    if (!isCloudflareAccessChallenge(response)) {
      return response;
    }
    discardResponse(response);
    rejectedTokens.add(token);
  }
}

/**
 * Browser sign-in needs stdin and an output terminal. For JSON database execution, the child
 * process's stdout already goes to the caller's stderr.
 */
function signInOutput(): 1 | 2 | undefined {
  if (!process.stdin.isTTY) {
    return undefined;
  }
  if (process.stdout.isTTY) {
    return 1;
  }
  return process.stderr.isTTY ? 2 : undefined;
}

function canSignIn(): boolean {
  return signInOutput() !== undefined;
}

/**
 * Sign in through the browser. `--quiet` keeps the JWT off the terminal. A running spinner reads
 * the keyboard, so it is paused: otherwise Ctrl+C would not reach `cloudflared`.
 */
function runCloudflaredLogin(origin: string): void {
  printAboveSpinner(() => {
    console.error(`Authenticate to Cloudflare Access for ${origin}.`);
    runCloudflared(['access', 'login', '--quiet', origin], {
      output: signInOutput(),
      timeoutMs: 120_000,
    });
  });
}

/** What `cloudflared` printed, `null` if it failed, or `undefined` if it is not installed. */
function runCloudflared(
  args: Array<string>,
  opts?: { output?: 1 | 2; timeoutMs?: number },
): string | null | undefined {
  const result = spawnSync('cloudflared', args, {
    encoding: 'utf8',
    stdio: opts?.output ? ['inherit', opts.output, 'inherit'] : ['ignore', 'pipe', 'pipe'],
    timeout: opts?.timeoutMs ?? 5000,
  });
  // Ctrl+C goes to `cloudflared` while it runs. Stop the command too.
  if (result.signal === 'SIGINT') {
    throw new PlatformSignInCancelledError();
  }
  if (result.error && 'code' in result.error && result.error.code === 'ENOENT') {
    return undefined;
  }
  if (result.error || result.status !== 0) {
    return null;
  }
  const out = (result.stdout ?? '').trim();
  return out.length > 0 ? out : null;
}

/** A protected API and proxy have separate audiences and separately scoped credentials. */
export function ensurePlatformProxyAccess(apiUrl: string, proxyUrl: string): void {
  ensurePlatformAccessToken(apiUrl);
  ensurePlatformAccessToken(proxyUrl, Object.keys(cfAccessHeaders(process.env, apiUrl)).length > 0);
}
