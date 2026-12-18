import { defineCommand } from '../cli-command.ts';
import type { CliCommand, CliInput } from '../cli-command.ts';

async function runCloudflare(input: CliInput): Promise<void> {
  const { runCloudflareCommand } = await import('../cloudflare-cmd.ts');
  await runCloudflareCommand(input.root, {
    subcommand: input.path[1] as 'login' | 'status' | 'logout',
  });
}

export const cloudflareCommand: CliCommand = defineCommand({
  description: 'Manage Cloudflare sign-in and inspect the deployment account',
  summary: 'Manage Cloudflare authentication used by Void.',
  subcommands: {
    login: defineCommand({
      description: 'Sign in or switch users with browser OAuth',
      summary: 'Sign in again or switch Cloudflare users with browser OAuth.',
      run: runCloudflare,
    }),
    status: defineCommand({
      description: 'Show identity, authentication, and the deployment account',
      summary:
        'Show Cloudflare identity, authentication, accessible accounts, and the pinned deployment account.',
      run: runCloudflare,
    }),
    logout: defineCommand({ description: 'Remove the local browser session', run: runCloudflare }),
  },
});
