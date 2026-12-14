import { execFileSync } from 'node:child_process';
import type { AccountArgs } from './account-args.ts';
import { getToken, removeToken } from './auth.ts';
import { PlatformClient } from './client.ts';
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
    case 'logout':
      if (removeToken(root)) {
        printSuccess('Logged out.');
      } else {
        log.info('Not logged in.');
      }
      return;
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
      const [command, ...commandArgs] =
        process.platform === 'darwin'
          ? ['pbcopy']
          : process.platform === 'win32'
            ? ['clip']
            : ['xclip', '-selection', 'clipboard'];
      try {
        // xclip keeps serving the selection from a background child that inherits its stdio.
        // Piped output would never reach end-of-file, so give the tool nothing to hold open.
        execFileSync(command, commandArgs, { input: token, stdio: ['pipe', 'ignore', 'ignore'] });
        printSuccess('Token copied to clipboard.');
      } catch {
        log.warn('Could not copy to clipboard. Run `void account token` again.');
      }
      return;
    }
  }
}
