import { defineCommand } from '../cli-command.ts';
import type { CliCommand } from '../cli-command.ts';

export const connectCommand: CliCommand = defineCommand({
  description: 'Connect to Cloudflare or a Void platform',
  summary:
    'Connect this project to Cloudflare or an existing Void platform. Platform hostnames default to HTTPS.',
  args: ['[url]'],
  options: {
    platform: {
      type: 'string',
      choices: ['cloudflare', 'void'],
      description: 'Choose the deployment destination',
    },
    'no-login': { type: 'boolean', description: 'Save a Void connection without authenticating' },
  },
  examples: [
    ['void connect', 'Choose a destination and sign in'],
    ['void connect platform.example.com', 'Join a Void platform'],
    ['void connect --platform cloudflare', 'Sign in and select a Cloudflare account'],
  ],
  run: async (input) => {
    const [{ toConnectArgs }, { runConnectCommand }] = await Promise.all([
      import('../connect-args.ts'),
      import('../connect.ts'),
    ]);
    await runConnectCommand(input.root, toConnectArgs(input));
  },
});
