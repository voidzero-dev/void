import type { AccountArgs } from './account-args.ts';
import { getToken, removeToken } from './auth.ts';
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
          throw new Error('Not logged in. Run `void account login` first.');
        }
        await new PlatformClient(token, { root }).signOutEverywhere();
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
        throw new Error('Not logged in. Run `void account login` first.');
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
        throw new Error('Login failed. Run `void account login` to try again.');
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
