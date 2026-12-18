import { defineCommand } from '../cli-command.ts';
import type { CliCommand } from '../cli-command.ts';

export const flagsCommand: CliCommand = defineCommand({
  description: 'Manage feature flags',
  summary: 'Manage feature flags on the saved deployment destination.',
  subcommands: {
    set: defineCommand({
      description: 'Set a boolean, string, number, or JSON flag default',
      args: ['<key>', '<value>'],
      dashArgs: ['value'],
      allowEmptyArgs: ['value'],
      options: {
        'replace-definition': {
          type: 'boolean',
          prompt: true,
          description:
            'Add a missing variation by replacing the full flag. Concurrent edits can be overwritten.',
        },
      },
      run: async (input) => {
        const [{ toFlagArgs }, { runFlagCommand }] = await Promise.all([
          import('../flags-args.ts'),
          import('../flags.ts'),
        ]);
        await runFlagCommand(input.root, toFlagArgs(input));
      },
    }),
  },
});
