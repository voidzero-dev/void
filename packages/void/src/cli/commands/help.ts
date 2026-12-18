import { defineCommand } from '../cli-command.ts';
import type { CliCommand } from '../cli-command.ts';

export const helpCommand: CliCommand = defineCommand({
  description: 'Show help message',
  args: ['[command...]'],
  run: async (input) => {
    const [{ printCommandHelp, printGlobalHelp }, { voidCommand }] = await Promise.all([
      import('../command-help.ts'),
      import('../commands.ts'),
    ]);
    const path = input.args.command;
    if (path.length === 0) {
      printGlobalHelp(voidCommand);
    } else {
      printCommandHelp(voidCommand, path);
    }
  },
});
