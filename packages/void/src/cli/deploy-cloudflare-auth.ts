import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  CloudflareWorkerInspectionError,
  cloudflareCommandDiagnostic,
  isWorkerNotFound,
} from '@void/deploy-cloudflare';
import type { CloudflareCommandResult, ExistingCloudflareWorker } from '@void/deploy-cloudflare';
import { isCI as ciInfoIsCI } from 'ci-info';
import { chooseCloudflareAccount } from './cloudflare-account-picker.ts';
import {
  CloudflareAuthenticationError,
  cloudflareCredentialOverrides,
  ensureCloudflareAuthentication,
  parseCloudflareAuthSession,
} from './cloudflare-auth.ts';
import type { CloudflareAuthSession } from './cloudflare-auth.ts';
import {
  describeCloudflareChildFailure,
  formatCloudflareChildFailure,
} from './cloudflare-child-report.ts';
import { executeCloudflareOperation } from './cloudflare-executor.ts';
import { prepareExistingCloudflareDeploy } from './cloudflare-link.ts';
import { createCloudflareProcessRunner, isCleanCloudflareExit } from './cloudflare-process.ts';
import { log } from './deploy-helpers.ts';
import { CloudflareAuthSecretError, BETTER_AUTH_SECRET_NAME } from './deploy-resources.ts';
import { deployChildEnv } from './deploy-transport.ts';
import type { DeployWranglerRun, DeployWranglerRunResult } from './deploy-types.ts';
import {
  listSelfHostSecretNames,
  SelfHostFirstDeployError,
  SelfHostSecretListError,
} from './env-validation.ts';
import { getErrorMessage } from './output.ts';
import { writeProvisionedWranglerConfig } from './wrangler.ts';

/** Run typed provider operations in the pinned account and API context. */
export function createDeployWranglerRunner(
  root: string,
  accountId: string | undefined,
  apiBaseUrl: string,
): DeployWranglerRun {
  const runInChild = createCloudflareProcessRunner({
    root,
    accountId,
    apiBaseUrl,
    env: () => deployChildEnv(accountId, apiBaseUrl),
  });
  return (operation, opts) =>
    executeCloudflareOperation(
      operation,
      { root, accountId, apiBaseUrl, capture: opts.capture, input: opts.input },
      (childOperation) => runInChild(childOperation, opts),
    );
}

/** Retry an existing-Worker read only when a fresh identity check proves the session is gone. */
export async function prepareExistingCloudflareDeployWithAuth(
  options: Parameters<typeof prepareExistingCloudflareDeploy>[0],
  beforeRun: () => boolean,
): Promise<ExistingCloudflareWorker | null> {
  try {
    return await prepareExistingCloudflareDeploy(options);
  } catch (error) {
    if (!(error instanceof CloudflareWorkerInspectionError)) {
      throw error;
    }
    if (!beforeRun()) {
      throw new CloudflareAuthenticationError(
        'The Cloudflare uploader changed during Worker verification.',
        'uploader-changed',
      );
    }
    const configPath = existsSync(options.configPath) ? options.configPath : undefined;
    const identity = await options.runWrangler(
      { type: 'auth.whoami', configPath },
      { capture: true },
    );
    const session = isCleanCloudflareExit(identity)
      ? parseCloudflareAuthSession(identity.data)
      : null;
    const wrongAccount =
      session !== null &&
      session.accounts.length > 0 &&
      !session.accounts.some((account) => account.id === options.accountId);
    if (session && !wrongAccount) {
      // Authentication works. Preserve the original Worker/permission error.
      throw error;
    }
    const loggedOut = (identity.data as { loggedIn?: unknown } | undefined)?.loggedIn === false;
    const authenticationError =
      loggedOut ||
      wrongAccount ||
      /authentication is required|not authenticated|no api token|invalid.*token|expired.*token|unauthorized/i.test(
        identity.stderr,
      );
    if (!authenticationError || identity.signal || identity.error) {
      // oxlint-disable-next-line preserve-caught-error -- Provider credential and session failures are translated to a safe user-facing message.
      throw new Error(
        'Could not verify the Cloudflare session after the Worker check failed. Run `void cloudflare status` and retry.',
      );
    }
    const overrides = cloudflareCredentialOverrides();
    if (overrides.length > 0) {
      // oxlint-disable-next-line preserve-caught-error -- Provider credential and session failures are translated to a safe user-facing message.
      throw new Error(
        `Cloudflare credentials from ${overrides.join(', ')} were rejected or cannot access account ${options.accountId}. Correct or unset them, then retry the deploy.`,
      );
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      // oxlint-disable-next-line preserve-caught-error -- Provider credential and session failures are translated to a safe user-facing message.
      throw new Error(
        wrongAccount
          ? `The Cloudflare session cannot access account ${options.accountId}. Run \`void cloudflare login\` with the correct user, or set a token for that account in CI, then retry.`
          : 'Cloudflare authentication expired or is unavailable. Run `void cloudflare login` in a terminal, or set CLOUDFLARE_API_TOKEN in CI, then retry.',
      );
    }
    log.warn(
      wrongAccount
        ? 'The current Cloudflare session cannot access the deployment account. Signing in before retrying the Worker check.'
        : 'Cloudflare session is unavailable. Signing in before retrying the Worker check.',
    );
    const authenticated = await ensureCloudflareAuthentication({
      forceLogin: true,
      requireAccounts: true,
      beforeRun,
      runWrangler: (operation, capture) => options.runWrangler(operation, { capture }),
      configPath,
    });
    if (!authenticated.accounts.some((account) => account.id === options.accountId)) {
      // oxlint-disable-next-line preserve-caught-error -- Provider credential and session failures are translated to a safe user-facing message.
      throw new Error(
        `The signed-in Cloudflare user cannot access account ${options.accountId}. Sign in with a user who can access it, then retry.`,
      );
    }
    if (!beforeRun()) {
      throw new CloudflareAuthenticationError(
        'The Cloudflare uploader changed during sign-in.',
        'uploader-changed',
      );
    }
    return await prepareExistingCloudflareDeploy(options);
  }
}

export async function chooseCloudflareDeployAccount(options: {
  persist?: boolean;
  beforeWranglerRun: () => boolean;
  configPath: string;
  root: string;
  runWrangler: DeployWranglerRun;
}): Promise<string> {
  const session = await ensureCloudflareAuthentication({
    beforeRun: options.beforeWranglerRun,
    requireAccounts: true,
    runWrangler: (operation, capture) => options.runWrangler(operation, { capture }),
    configPath: existsSync(options.configPath) ? options.configPath : undefined,
  });
  const account = await chooseCloudflareAccount({
    session,
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    multipleAccountsMessage:
      'Multiple Cloudflare accounts are available. Set CLOUDFLARE_ACCOUNT_ID in CI, or run `void init` interactively to choose one.',
    cancelledMessage: 'Cloudflare account selection was cancelled.',
    save: (chosen) => {
      if (options.persist !== false) {
        writeProvisionedWranglerConfig(
          options.root,
          { accountId: chosen.id },
          { configPath: options.configPath },
        );
      }
    },
  });
  return account.id;
}

/**
 * Cloudflare refused the credential for this account: code 9109, or code 10000 with its
 * "Authentication error" message. Only Cloudflare's code and message count, never other text in
 * the diagnostic such as a request path or Worker name, and code 10000 alone isn't enough.
 */
export function isCloudflareAccessDenied(errorCode: number | undefined, text: string): boolean {
  return (
    errorCode === 9109 ||
    // cf prints the code first. The operation runner expands [10000] to [code: 10000].
    (errorCode === 10_000 &&
      (/\[(?:code: )?10000\] Authentication error\b/i.test(text) ||
        /\bAuthentication error \[code: 10000\]/i.test(text)))
  );
}

/** Name the account, the identity Cloudflare refused when known, and how to switch. */
export function formatCloudflareAccountAccessDenied(
  accountId: string,
  session?: CloudflareAuthSession | null,
): string {
  const account = session?.accounts.find((entry) => entry.id === accountId);
  const target = account ? `${account.name} (${accountId})` : accountId;
  const [credential] = cloudflareCredentialOverrides();
  const profile = session?.profile && session.profile !== 'default' ? session.profile : undefined;
  const user = session?.email ? ` as ${session.email}` : '';
  let identity: string | undefined;
  let fix: string;
  if (credential?.endsWith('_API_KEY')) {
    identity = `Void is using the Global API Key in ${credential}${user}.`;
    fix = `Set ${credential} and its email to a key for a user who can access Workers in account ${accountId}, or unset them and set a CLOUDFLARE_API_TOKEN for that account, then retry.`;
  } else if (credential) {
    identity = `Void is using the token in ${credential}.`;
    fix = `Set ${credential} to a token that can access Workers in account ${accountId}, then retry.`;
  } else {
    // cf can bind a named profile to the project directory; login re-authenticates that profile.
    identity = profile
      ? `Void is signed in to Cloudflare${user} through the cf profile "${profile}", which this project uses.`
      : user
        ? `Void is signed in to Cloudflare${user}.`
        : undefined;
    fix = `Run \`void cloudflare login\` in this project and sign in${profile ? ` to the "${profile}" profile` : ''} as a user who can access Workers in account ${accountId}, or set a CLOUDFLARE_API_TOKEN for that account, then retry.`;
  }
  return [
    `Cloudflare refused access to Workers in account ${target}.`,
    ...(identity ? [identity] : []),
    fix,
  ].join(' ');
}

/** The session behind a refused Cloudflare call, so its error can name the user and account. */
export async function readCloudflareDeploySession(
  runWrangler: DeployWranglerRun,
  configPath: string,
): Promise<CloudflareAuthSession | null> {
  const identity = await runWrangler(
    { type: 'auth.whoami', configPath: existsSync(configPath) ? configPath : undefined },
    { capture: true },
  );
  return isCleanCloudflareExit(identity) ? parseCloudflareAuthSession(identity.data) : null;
}

/**
 * Read the Worker's deployments in the deployment account before anything is built or created.
 * A session can list an account and still be refused its Workers, which would otherwise only
 * surface after provisioning, at the activation snapshot. Returns false after logging a refusal;
 * any other failure is left to the later steps that report it.
 */
export async function confirmCloudflareWorkerAccess(options: {
  accountId: string;
  configPath: string;
  workerName: string;
  runWrangler: DeployWranglerRun;
}): Promise<boolean> {
  const read = await options.runWrangler(
    {
      type: 'deployments.status',
      configPath: existsSync(options.configPath) ? options.configPath : undefined,
      workerName: options.workerName,
    },
    { capture: true },
  );
  if (isCleanCloudflareExit(read) || isWorkerNotFound(read) || read.signal || read.error) {
    return true;
  }
  const diagnostic =
    cloudflareCommandDiagnostic({ status: read.status, stdout: '', stderr: read.stderr }) ?? '';
  if (!isCloudflareAccessDenied(read.errorCode, diagnostic)) {
    return true;
  }
  const session = await readCloudflareDeploySession(options.runWrangler, options.configPath);
  log.error(
    [
      `deploy: ${formatCloudflareAccountAccessDenied(options.accountId, session)} Nothing was built or created.`,
      ...(diagnostic ? ['', diagnostic] : []),
    ].join('\n'),
  );
  return false;
}

/** Non-interactive when CI is detected or stdin/stdout is not a TTY. */
export function isWranglerNonInteractiveOrCI(): boolean {
  return ciInfoIsCI || !(process.stdin.isTTY && process.stdout.isTTY);
}

const GLOBAL_API_KEY_SESSION =
  'the session uses a Global API Key (CLOUDFLARE_API_KEY), which this step cannot use. ' +
  'Set CLOUDFLARE_API_TOKEN, or unset CLOUDFLARE_API_KEY and run `void cloudflare login`, then retry.';

/** A session credential, or a failure that keeps the helper child's cause and diagnostic. */
export type WranglerAuthTokenResult =
  | { ok: true; token: string }
  | { ok: false; failure: CloudflareCommandResult };

const fail = (
  status: number,
  signal: NodeJS.Signals | null | undefined,
  stderr: string,
): WranglerAuthTokenResult => ({
  ok: false,
  // A clean status here would read as a successful upload.
  failure: {
    status: status === 0 ? 1 : status,
    ...(signal ? { signal } : {}),
    stdout: '',
    stderr,
  },
});

/**
 * Read the current Cloudflare session bearer through the pinned deploy runner, for API calls
 * Void makes itself. The token goes only to the caller. A failure is built fresh from the
 * child's status, signal and stderr: it never carries the child's errorCode, failure, errors
 * or data, so an auth failure can never be read as a Cloudflare upload error.
 */
export async function readWranglerAuthToken(
  runWrangler: DeployWranglerRun,
  configPath: string,
): Promise<WranglerAuthTokenResult> {
  let result: DeployWranglerRunResult;
  try {
    result = await Promise.resolve(
      runWrangler({ type: 'auth.token', configPath }, { capture: true }),
    );
  } catch (error) {
    return fail(
      1,
      null,
      `${describeCloudflareChildFailure({ status: 1, error: getErrorMessage(error) })}.`,
    );
  }
  const parsed = result.data as { type?: unknown; token?: unknown } | null | undefined;
  if (!isCleanCloudflareExit(result)) {
    // A Global API Key session has no bearer; the child marks it so the next step can be named.
    if (parsed?.type === 'api_key' && !result.error && !result.signal) {
      return fail(result.status, null, GLOBAL_API_KEY_SESSION);
    }
    return fail(result.status, result.signal, formatCloudflareChildFailure(result));
  }
  const type = parsed?.type;
  const token = parsed?.token;
  return (type === 'oauth' || type === 'api_token') && typeof token === 'string' && token.length > 0
    ? { ok: true, token }
    : fail(1, null, 'the Void CLI helper process returned no session credential.');
}

/** {@link readWranglerAuthToken} for callers that only need the token; every failure is `null`. */
export async function runWranglerAuthToken(
  runWrangler: DeployWranglerRun,
  configPath: string,
): Promise<string | null> {
  const read = await readWranglerAuthToken(runWrangler, configPath);
  return read.ok ? read.token : null;
}

/**
 * Ensure an auth-enabled worker has one persistent Better Auth secret.
 *
 * Existing remote secrets are adopted unchanged. A missing secret is generated
 * once, streamed to `wrangler secret put` over stdin (never argv), then verified
 * by listing names again. A not-yet-deployed Worker is the one safe list failure
 * treated as absence because Wrangler can attach a secret to its draft Worker.
 */
export async function ensureCloudflareAuthSecret(options: {
  root: string;
  configPath: string;
  accountId?: string;
  workerName: string;
  runWrangler: DeployWranglerRun;
  beforeWranglerRun?: () => boolean;
}): Promise<{ created: boolean; workerWasMissing?: true; candidateSecret?: string }> {
  let workerWasMissing = false;
  const beforeRun = (): void => {
    if (options.beforeWranglerRun && !options.beforeWranglerRun()) {
      throw new CloudflareAuthSecretError('', 'uploader-changed');
    }
  };
  const list = async (allowMissingWorker: boolean): Promise<Array<string>> => {
    beforeRun();
    try {
      return await listSelfHostSecretNames(
        {
          root: options.root,
          configPath: options.configPath,
          accountId: options.accountId,
          workerName: options.workerName,
          runWrangler: (args) => options.runWrangler(args, { capture: true }),
        },
        [BETTER_AUTH_SECRET_NAME],
      );
    } catch (error) {
      if (allowMissingWorker && error instanceof SelfHostFirstDeployError) {
        workerWasMissing = true;
        return [];
      }
      if (error instanceof SelfHostSecretListError) {
        throw new CloudflareAuthSecretError(
          `deploy: could not confirm the remote ${BETTER_AUTH_SECRET_NAME}. ` +
            'No worker was uploaded. Run `void secret list` to diagnose the Cloudflare response, then retry.',
          allowMissingWorker ? 'list-failed' : 'verification-failed',
        );
      }
      throw error;
    }
  };

  const existing = await list(true);
  if (existing.includes(BETTER_AUTH_SECRET_NAME)) {
    return { created: false };
  }

  const secret = randomBytes(32).toString('hex');
  if (workerWasMissing) {
    // cf uploads secrets with the initial Worker version. The API's standalone
    // secret endpoints reject a Worker that has not been created yet.
    return { created: true, workerWasMissing: true, candidateSecret: secret };
  }
  beforeRun();
  let put: DeployWranglerRunResult;
  try {
    put = await Promise.resolve(
      options.runWrangler(
        {
          type: 'secret.put',
          name: BETTER_AUTH_SECRET_NAME,
          configPath: options.configPath,
          workerName: options.workerName,
        },
        { capture: true, input: `${secret}\n` },
      ),
    );
  } catch {
    throw new CloudflareAuthSecretError(
      `deploy: could not create the remote ${BETTER_AUTH_SECRET_NAME}. ` +
        `No worker was uploaded. Run \`void secret put ${BETTER_AUTH_SECRET_NAME}\` and retry.`,
      'put-failed',
    );
  }
  if (!isCleanCloudflareExit(put)) {
    throw new CloudflareAuthSecretError(
      `deploy: could not create the remote ${BETTER_AUTH_SECRET_NAME} ` +
        `(Cloudflare command exit ${String(put.status)}). No worker was uploaded. ` +
        `Run \`void secret put ${BETTER_AUTH_SECRET_NAME}\` and retry.`,
      'put-failed',
    );
  }

  const verified = await list(false);
  if (!verified.includes(BETTER_AUTH_SECRET_NAME)) {
    throw new CloudflareAuthSecretError(
      `deploy: Cloudflare reported success but ${BETTER_AUTH_SECRET_NAME} was not present afterward. ` +
        'No worker was uploaded; retry once Cloudflare secret storage is available.',
      'verification-failed',
    );
  }
  return { created: true };
}
