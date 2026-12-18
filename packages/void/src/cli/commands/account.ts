import { defineCommand } from '../cli-command.ts';
import type { CliCommand, CliInput } from '../cli-command.ts';

async function runAccount(input: CliInput): Promise<void> {
  const [{ toAccountArgs }, { runAccountCommand }] = await Promise.all([
    import('../account-args.ts'),
    import('../account-cmd.ts'),
  ]);
  await runAccountCommand(input.root, toAccountArgs(input));
}

export const accountCommand: CliCommand = defineCommand({
  description: 'Manage your Void platform account',
  subcommands: {
    login: defineCommand({
      description: 'Log in with an enabled platform login method',
      run: runAccount,
    }),
    link: defineCommand({
      description: 'Link another login method to your account',
      summary: 'Sign in again, then verify and link another login method to your existing account.',
      args: ['[connection-id]'],
      run: runAccount,
    }),
    logout: defineCommand({
      description: 'Log out and remove credentials',
      options: {
        everywhere: {
          type: 'boolean',
          description: 'Also end every other session: browsers, CLIs and connected apps',
        },
      },
      run: runAccount,
    }),
    whoami: defineCommand({ description: 'Show the logged-in username', run: runAccount }),
    token: defineCommand({ description: 'Copy auth token to clipboard', run: runAccount }),
  },
});
