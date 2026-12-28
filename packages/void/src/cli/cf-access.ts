import { spawnSync } from 'node:child_process';
import { cfAccessHeaders } from '../shared/cf-access.ts';
import { printAboveSpinner } from './active-spinner.ts';
import { readKeyringPassword, writeKeyringPassword } from './keyring.ts';
import { Buffer } from './node-buffer.ts';
import { normalizePlatformApiUrl, platformCredentialAccount } from './platform-registry.ts';

const ACCESS_KEYRING_SERVICE = 'dev.void.cli.access';
const serviceTokenHint = (origin: string) =>
  `or set VOID_ACCESS_CREDENTIALS with an entry for ${origin}. See https://void.cloud/guide/platform/installation/maintenance#company-access`;
const keyringTokens = new Map<string, string | null>();

function usableToken(token: string): boolean {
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

function forgetOriginToken(origin: string): void {
  const raw = process.env.VOID_ACCESS_CREDENTIALS;
  if (!raw) {
    return;
  }
  const entries = { ...readOriginCredentials(raw) };
  delete entries[origin];
  process.env.VOID_ACCESS_CREDENTIALS = JSON.stringify(entries);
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

/**
 * The Access credentials that can be sent to `origin` now: a service token, or a sign-in that has
 * not expired. Never signs in, so a platform that no longer uses Access needs no new sign-in.
 */
export function readPlatformAccessHeaders(origin: string): Record<string, string> {
  if (!origin.startsWith('https://')) {
    return {};
  }
  const headers = cfAccessHeaders(process.env, origin);
  if (
    headers['CF-Access-Client-Id'] ||
    (headers['cf-access-token'] && usableToken(headers['cf-access-token']))
  ) {
    return headers;
  }
  const saved = readSavedToken(origin);
  if (!saved || !usableToken(saved)) {
    return {};
  }
  rememberOriginToken(origin, saved);
  return cfAccessHeaders(process.env, origin);
}

/** Called for a selected origin, never for a redirect destination. */
export function ensurePlatformAccessToken(
  apiUrl: string,
  challenged = false,
  required = false,
  rejectedToken?: string,
): void {
  const origin = normalizePlatformApiUrl(apiUrl);
  if (!origin.startsWith('https://')) {
    return;
  }
  const headers = cfAccessHeaders(process.env, origin);
  if (headers['CF-Access-Client-Id']) {
    return;
  }
  if (!challenged && Object.keys(readPlatformAccessHeaders(origin)).length > 0) {
    return;
  }
  const stored = readSavedToken(origin);
  if (!challenged && !required && !stored && !headers['cf-access-token']) {
    return;
  }
  const rejectedTokens = new Set(
    [headers['cf-access-token'], stored, rejectedToken].filter(
      (token): token is string => typeof token === 'string' && token.length > 0,
    ),
  );
  if (challenged && rejectedTokens.size > 0) {
    forgetOriginToken(origin);
    keyringTokens.set(origin, null);
    if (!canSignIn()) {
      throw new Error(
        `platform: Cloudflare Access rejected the saved sign-in for ${origin}. Run this command in a terminal to sign in again, ${serviceTokenHint(origin)}`,
      );
    }
    runCloudflaredLogin(origin, `Renew Cloudflare Access authentication for ${origin}.`);
  }
  let token = runCloudflared(['access', 'token', `-app=${origin}`]);
  if (token && rejectedTokens.has(token)) {
    token = null;
  }
  if ((!token || !usableToken(token)) && canSignIn()) {
    runCloudflaredLogin(origin, `Authenticate to Cloudflare Access for ${origin}.`);
    token = runCloudflared(['access', 'token', `-app=${origin}`]);
  }
  if (!token || !usableToken(token)) {
    throw new Error(
      `platform: Cloudflare Access requires a sign-in for ${origin}. Install cloudflared and run this command in a terminal, ${serviceTokenHint(origin)}`,
    );
  }
  rememberOriginToken(origin, token);
  keyringTokens.set(origin, token);
  // Keychain failure keeps the credential only in process memory, never in a plaintext file.
  writeKeyringPassword(ACCESS_KEYRING_SERVICE, platformCredentialAccount(origin), token);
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
function runCloudflaredLogin(origin: string, message: string): void {
  printAboveSpinner(() => {
    console.error(message);
    runCloudflared(['access', 'login', '--quiet', origin], {
      output: signInOutput(),
      timeoutMs: 120_000,
    });
  });
}

function runCloudflared(
  args: Array<string>,
  opts?: { output?: 1 | 2; timeoutMs?: number },
): string | null {
  const result = spawnSync('cloudflared', args, {
    encoding: 'utf8',
    stdio: opts?.output ? ['inherit', opts.output, 'inherit'] : ['ignore', 'pipe', 'pipe'],
    timeout: opts?.timeoutMs ?? 5000,
  });
  // Ctrl+C goes to `cloudflared` while it runs. Stop the command too.
  if (result.signal === 'SIGINT') {
    throw new Error('platform: Cancelled.');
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
  ensurePlatformAccessToken(
    proxyUrl,
    false,
    Object.keys(cfAccessHeaders(process.env, apiUrl)).length > 0,
  );
}
