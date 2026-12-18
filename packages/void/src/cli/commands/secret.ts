import { defineCommand } from '../cli-command.ts';
import type { CliCommand, CliInput } from '../cli-command.ts';

const project = {
  type: 'string',
  value: '<name>',
  once: true,
  description: 'Project name override',
} as const;

async function runSecret(input: CliInput): Promise<void> {
  const [{ toSecretArgs }, { runSecretCommand }] = await Promise.all([
    import('../secret-args.ts'),
    import('../secret.ts'),
  ]);
  await runSecretCommand(input.root, toSecretArgs(input));
}

export const secretCommand: CliCommand = defineCommand({
  description: 'Manage project secrets',
  summary: 'Manage production secrets for Void projects.',
  subcommands: {
    list: defineCommand({
      description: 'List project secrets',
      options: { project },
      run: runSecret,
    }),
    put: defineCommand({
      description: 'Set a project secret',
      args: ['<name>'],
      options: { project },
      run: runSecret,
    }),
    delete: defineCommand({
      description: 'Delete a project secret',
      args: ['<name>'],
      options: { project },
      run: runSecret,
    }),
    sync: defineCommand({
      description: 'Sync secrets from a dotenv file',
      args: ['<file>'],
      options: {
        project,
        yes: {
          type: 'boolean',
          once: true,
          description: 'Skip confirmation (required in CI and non-interactive shells)',
        },
      },
      run: runSecret,
    }),
  },
});
