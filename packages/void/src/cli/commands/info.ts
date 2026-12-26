import { defineCommand } from '../cli-command.ts';
import type { CliCommand } from '../cli-command.ts';

export const infoCommand: CliCommand = defineCommand({
  description:
    'Inspect persistent resource names in this project, and the routes other apps can call, without deploying',
  options: { json: { type: 'boolean', description: 'Write structured JSON to stdout' } },
  examples: [['void info', 'Find names to preserve before moving persistent definitions']],
  run: async (input) => {
    const { runInfoCommand } = await import('../info.ts');
    await runInfoCommand(input.root, { json: input.values.json ?? false });
  },
});
