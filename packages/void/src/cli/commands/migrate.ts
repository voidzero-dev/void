import { defineCommand } from '../cli-command.ts';
import type { CliCommand } from '../cli-command.ts';

export const migrateCommand: CliCommand = defineCommand({
  description: 'Update project configuration',
  examples: [['void migrate', 'Update project configuration']],
  run: async (input) => {
    const { runMigrateCommand } = await import('../migrate.ts');
    await runMigrateCommand(input.root);
  },
});
