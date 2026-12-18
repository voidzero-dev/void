import { defineCommand } from '../cli-command.ts';
import type { CliCommand } from '../cli-command.ts';

export const prepareCommand: CliCommand = defineCommand({
  description: 'Generate .void artifacts without starting Vite',
  examples: [['void prepare', 'Refresh generated project types']],
  run: async (input) => {
    const { runPrepareCommand } = await import('../prepare.ts');
    await runPrepareCommand(input.root);
  },
});
