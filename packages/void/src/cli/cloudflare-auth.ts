import type { CloudflareOperation } from '@void/deploy-cloudflare';
import { isCleanCloudflareExit } from './cloudflare-child-report.ts';
import { runCloudflareAuthOperation } from './cloudflare-session.ts';

export type CloudflareAccount = Readonly<{
  id: string;
  name: string;
}>;

export type CloudflareAuthRunResult = Readonly<{
  status: number | null;
  data?: unknown;
  stderr: string;
  stdout: string;
  signal?: NodeJS.Signals | null;
  error?: string | null;
}>;

export type CloudflareAuthRunner = (
  operation: CloudflareOperation,
  capture: boolean,
) => CloudflareAuthRunResult | Promise<CloudflareAuthRunResult>;

export type CloudflareAuthSession = Readonly<{
  accounts: ReadonlyArray<CloudflareAccount>;
  email?: string;
  authType?: string;
  /** The cf profile resolved for the project. */
  profile?: string;
}>;

export type EnsureCloudflareAuthenticationOptions = Readonly<{
  /**
   * Treat an explicit API token as sufficient for a pinned, non-discovery operation.
   * The operation itself remains the authoritative permission and validity check.
   */
  acceptApiToken?: boolean;
  /** Explicit login must authenticate again, even when an existing session works. */
  forceLogin?: boolean;
  beforeRun?: () => boolean;
  interactive?: boolean;
  /** Require whoami JSON to contain at least one account (account onboarding). */
  requireAccounts?: boolean;
  runWrangler: CloudflareAuthRunner;
  configPath?: string;
}>;

export class CloudflareAuthenticationError extends Error {
  override name = 'CloudflareAuthenticationError';
  readonly reason: 'login' | 'not-authenticated' | 'uploader-changed' | 'environment-credentials';

  constructor(message: string, reason: CloudflareAuthenticationError['reason']) {
    super(message);
    this.reason = reason;
  }
}

/**
 * Authenticate with Cloudflare, signing in through the browser when the session is missing.
 *
 * The caller owns the runner so deploy can retain its pinned account, API base,
 * config, and uploader-integrity boundary. `createCloudflareAuthRunner` runs the
 * auth operations in-process for other commands. CI remains token-only.
 */
export async function ensureCloudflareAuthentication(
  options: EnsureCloudflareAuthenticationOptions,
): Promise<CloudflareAuthSession> {
  if (options.forceLogin) {
    const overrides = cloudflareCredentialOverrides();
    if (overrides.length > 0) {
      throw new CloudflareAuthenticationError(
        `Cloudflare browser login cannot replace credentials supplied by ${overrides.join(', ')}. Remove these overrides from this shell and rerun \`void cloudflare login\`.`,
        'environment-credentials',
      );
    }
  }
  if (
    options.acceptApiToken &&
    !options.requireAccounts &&
    (process.env.CLOUDFLARE_API_TOKEN?.trim() || process.env.CF_API_TOKEN?.trim())
  ) {
    return { accounts: [] };
  }
  const run = async (
    operation: CloudflareOperation,
    capture: boolean,
  ): Promise<CloudflareAuthRunResult> => {
    if (options.beforeRun && !options.beforeRun()) {
      throw new CloudflareAuthenticationError('', 'uploader-changed');
    }
    return await options.runWrangler(operation, capture);
  };
  const whoami: CloudflareOperation = {
    type: 'auth.whoami',
    ...(options.configPath ? { configPath: options.configPath } : {}),
  };
  const readSession = async (): Promise<CloudflareAuthSession | null> => {
    const result = await run(whoami, true);
    if (!isCleanCloudflareExit(result)) {
      return null;
    }
    const session = parseCloudflareAuthSession(result.data);
    if (options.requireAccounts) {
      return session && session.accounts.length > 0 ? session : null;
    }
    return session;
  };

  const existing = options.forceLogin ? null : await readSession();
  if (existing) {
    return existing;
  }

  // These take precedence over the browser session, so a browser login can't fix them.
  const overrides = cloudflareCredentialOverrides();
  if (overrides.length > 0) {
    throw new CloudflareAuthenticationError(
      `The Cloudflare credentials in ${overrides.join(', ')} were rejected or can't access any account, and browser sign-in can't replace them. Correct or unset them, then retry.`,
      'environment-credentials',
    );
  }

  const interactive = options.interactive ?? (process.stdin.isTTY && process.stdout.isTTY);
  if (!interactive) {
    throw new CloudflareAuthenticationError(
      'Cloudflare authentication is required. Set CLOUDFLARE_API_TOKEN in CI, or run `void cloudflare login` in an interactive terminal.',
      'not-authenticated',
    );
  }

  const login = await run({ type: 'auth.login' }, false);
  if (!isCleanCloudflareExit(login)) {
    throw new CloudflareAuthenticationError(
      'Cloudflare browser sign-in did not complete. Run `void cloudflare login` to try again.',
      'login',
    );
  }

  const authenticated = await readSession();
  if (!authenticated) {
    throw new CloudflareAuthenticationError(
      'Cloudflare sign-in completed without a usable session. Run `void cloudflare login` to try again.',
      'not-authenticated',
    );
  }
  return authenticated;
}

/**
 * Credential names only: never include their values in diagnostics. In the order Void uses
 * them: a Global API Key with its email wins over an API token.
 */
export function cloudflareCredentialOverrides(
  source: NodeJS.ProcessEnv = process.env,
): Array<string> {
  const set = (key: string) => Boolean(source[key]?.trim());
  const tokens = ['CLOUDFLARE_API_TOKEN', 'CF_API_TOKEN'].filter(set);
  const key = ['CLOUDFLARE_API_KEY', 'CF_API_KEY'].find(set);
  const email = ['CLOUDFLARE_EMAIL', 'CF_EMAIL'].find(set);
  return [...(key && email ? [key, email] : []), ...tokens];
}

export function parseCloudflareAuthSession(value: unknown): CloudflareAuthSession | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (record.loggedIn !== true || !Array.isArray(record.accounts)) {
    return null;
  }

  const accounts: Array<CloudflareAccount> = [];
  for (const account of record.accounts) {
    if (!account || typeof account !== 'object' || Array.isArray(account)) {
      continue;
    }
    const item = account as Record<string, unknown>;
    if (typeof item.id !== 'string' || item.id.length === 0) {
      continue;
    }
    accounts.push({
      id: item.id,
      name:
        typeof item.name === 'string' && item.name.length > 0 ? item.name : 'Cloudflare account',
    });
  }
  return {
    accounts,
    ...(typeof record.email === 'string' && record.email ? { email: record.email } : {}),
    ...(typeof record.authType === 'string' && record.authType
      ? { authType: record.authType }
      : {}),
    ...(typeof record.profile === 'string' && record.profile ? { profile: record.profile } : {}),
  };
}

/**
 * Run Cloudflare auth operations in-process for the project at `root`, reporting each one the
 * way every other Cloudflare operation is reported.
 */
export function createCloudflareAuthRunner(root: string): CloudflareAuthRunner {
  return (operation) => runCloudflareAuthOperation(root, operation);
}
