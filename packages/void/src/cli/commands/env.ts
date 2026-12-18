import { defineCommand } from '../cli-command.ts';
import type { CliCommand } from '../cli-command.ts';

export const envCommand: CliCommand = defineCommand({
  description: 'Validate env.ts or generate types',
  summary: 'Validate env.ts and generate environment types.',
  subcommands: {
    check: defineCommand({
      description: 'Validate local .env or remote secret names',
      summary: 'Validate local .env or required remote secret names.',
      options: {
        remote: {
          type: 'boolean',
          prompt: true,
          description: 'Check required server keys as remote secrets',
        },
      },
      run: async (input) => {
        const { runEnvCommand } = await import('../env.ts');
        await runEnvCommand(input.root, {
          subcommand: 'check',
          useRemoteSecrets: input.values.remote === true,
        });
      },
    }),
    types: defineCommand({
      description: 'Regenerate .void/env.d.ts from env.ts',
      run: async (input) => {
        const { runEnvCommand } = await import('../env.ts');
        await runEnvCommand(input.root, { subcommand: 'types' });
      },
    }),
  },
});
