import { cloudflareCredentialOverrides } from './cloudflare-auth.ts';
import type { CloudflareAccount, CloudflareAuthSession } from './cloudflare-auth.ts';
import { isCancel, select } from './interactive-prompts.ts';
import { highlightCommands, log } from './output.ts';

export type CloudflareAccountPickerOptions = Readonly<{
  session: CloudflareAuthSession;
  /** An account the project already names. Used without prompting when the session lists it. */
  pinnedAccountId?: string;
  interactive: boolean;
  /** Thrown when several accounts are listed and no prompt can run. */
  multipleAccountsMessage: string;
  cancelledMessage: string;
  /** Persist the chosen account before it is reported as configured. */
  save: (account: CloudflareAccount) => void;
}>;

/**
 * Choose the deployment account from the signed-in Cloudflare session, then save it.
 *
 * The session only lists accounts its credentials can reach, so whenever the user is shown that
 * list (or the only entry in it is picked for them) they are told how to reach another account.
 */
export async function chooseCloudflareAccount(
  options: CloudflareAccountPickerOptions,
): Promise<CloudflareAccount> {
  const { accounts } = options.session;
  const pinned = accounts.find((account) => account.id === options.pinnedAccountId);
  let account = pinned ?? accounts[0];
  if (!pinned && accounts.length > 1) {
    if (!options.interactive) {
      throw new Error(options.multipleAccountsMessage);
    }
    const id = await select({
      message: 'Choose a Cloudflare account:',
      initialValue: account.id,
      options: accounts.map((entry) => ({ value: entry.id, label: entry.name, hint: entry.id })),
    });
    if (isCancel(id)) {
      throw new Error(options.cancelledMessage);
    }
    account = accounts.find((entry) => entry.id === id) ?? account;
  }
  options.save(account);
  log.step(`Configured Cloudflare account: ${account.name}`);
  // Below the choice rather than above the prompt, so the list reads first.
  if (!pinned) {
    log.info(cloudflareAccountListNote(options.session));
  }
  return account;
}

/** Where the account list comes from, and how to get another account into it. */
export function cloudflareAccountListNote(session: CloudflareAuthSession): string {
  // Credentials in the environment replace the browser session, and `void cloudflare login`
  // refuses to run while they are set. A token reaches only the accounts it was scoped to; a
  // Global API Key reaches every account its user can access.
  const [credential] = cloudflareCredentialOverrides();
  if (credential?.endsWith('_API_KEY') || (!credential && session.authType === 'Global API Key')) {
    const source = credential
      ? `the user behind \`${credential}\``
      : "the Cloudflare API key's user";
    return highlightCommands(
      `Only accounts ${source} can access are available. For another, use a key or token for a user who can access it.`,
    );
  }
  if (credential || (session.authType && session.authType !== 'OAuth Token')) {
    const source = credential ? `\`${credential}\`` : 'the Cloudflare API token';
    return highlightCommands(
      `Only accounts ${source} can access are available. For another, use a token that can access it.`,
    );
  }
  // Login signs in to the cf profile bound to the project, so name it when it isn't the default.
  const profile = session.profile && session.profile !== 'default' ? session.profile : undefined;
  const user = profile
    ? `the Cloudflare user signed in to the cf profile "${profile}"`
    : 'the signed-in Cloudflare user';
  return highlightCommands(
    `Only accounts ${user} can access are available. For another, run ` +
      `\`void cloudflare login\`${profile ? ' in this project' : ''} as a user who can access it, ` +
      'or in CI set `CLOUDFLARE_ACCOUNT_ID` with a `CLOUDFLARE_API_TOKEN` for it.',
  );
}
