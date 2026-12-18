import type { AccountArgs } from './account-args.ts';
import { getApiUrl, getToken, readPlatformToken, removeToken } from './auth.ts';
import { PlatformClient } from './client.ts';
import { writeClipboard } from './clipboard.ts';
import { runLoginCommand } from './login.ts';
import { printSuccess, log } from './output.ts';

export async function runAccountCommand(root: string, args: AccountArgs): Promise<void> {
  switch (args.subcommand) {
    case 'login':
      return runLoginCommand(root);
    case 'link':
      return import('./auth-link.ts').then(({ runAuthLink }) =>
        runAuthLink(root, args.connectionId),
      );
    case 'logout': {
      if (args.everywhere) {
        const token = getToken(root);
        if (!token) {
          log.error('Not logged in. Run `void account login` first.');
          process.exit(1);
        }
        await new PlatformClient(token, { root }).signOutEverywhere();
      } else {
        await endSavedSession(root);
      }
      if (removeToken(root) || args.everywhere) {
        printSuccess(args.everywhere ? 'Signed out everywhere.' : 'Logged out.');
      } else {
        log.info('Not logged in.');
      }
      return;
    }
    case 'whoami': {
      const token = getToken(root);
      if (!token) {
        log.error('Not logged in. Run `void account login` first.');
        process.exit(1);
      }
      const client = new PlatformClient(token, { root });
      const user = await client.whoami();
      log.info(`${user.login} (${user.plan})`);
      return;
    }
    case 'token': {
      if (!getToken(root)) {
        await runLoginCommand(root);
      }
      const token = getToken(root);
      if (!token) {
        log.error('Login failed. Run `void account login` to try again.');
        process.exit(1);
      }
      if (writeClipboard(token)) {
        printSuccess('Token copied to clipboard.');
      } else {
        log.warn('Could not copy to clipboard. Run `void account token` again.');
      }
      return;
    }
  }
}

/**
 * Ends the saved login on the platform before its token is forgotten, so a copy of the token can't
 * outlive the logout. The local token is removed either way: an offline platform, or one from before
 * `POST /auth/logout`, must not keep the user signed in on this machine.
 */
async function endSavedSession(root: string): Promise<void> {
  const apiUrl = getApiUrl(root);
  const token = readPlatformToken(apiUrl);
  if (!token) {
    return;
  }
  try {
    // An older platform must still receive the request, so skip the minimum version check.
    await new PlatformClient(token, { apiUrl, checkPlatformVersion: false }).logout();
  } catch (error) {
    log.warn(
      `Could not end the session on ${apiUrl}: ${error instanceof Error ? error.message : String(error)}. The saved login is removed from this machine, but the platform may accept it until it expires.`,
    );
  }
}
