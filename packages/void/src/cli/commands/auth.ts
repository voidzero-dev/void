import { defineCommand } from '../cli-command.ts';
import type { CliCommand, CliInput } from '../cli-command.ts';

const platform = {
  type: 'string',
  choices: ['cloudflare', 'void'],
  once: true,
  description: 'Choose the destination explicitly',
} as const;

async function runAuth(input: CliInput): Promise<void> {
  const [{ toAuthArgs }, { runAuthRouter }] = await Promise.all([
    import('../auth-args.ts'),
    import('../auth-router.ts'),
  ]);
  await runAuthRouter(input.root, toAuthArgs(input));
}

export const authCommand: CliCommand = defineCommand({
  description: 'Sign in to this project’s Cloudflare or Void destination',
  summary:
    'Authenticate with this project’s saved Cloudflare or Void destination. Without one, choose interactively or pass --platform.',
  subcommands: {
    login: defineCommand({
      description: 'Sign in to the selected destination',
      options: { platform },
      run: runAuth,
    }),
    status: defineCommand({
      description: 'Show the selected destination’s identity',
      options: { platform },
      run: runAuth,
    }),
    logout: defineCommand({
      description: 'Sign out of the selected destination',
      options: { platform },
      run: runAuth,
    }),
  },
});
