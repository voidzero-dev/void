import { defineCommand } from '../cli-command.ts';
import type { CliCommand, CliInput } from '../cli-command.ts';

const project = { type: 'string', value: '<name>', description: 'Project name override' } as const;

async function runDomain(input: CliInput): Promise<void> {
  const [{ toDomainArgs }, { runDomainCommand }] = await Promise.all([
    import('../domain-args.ts'),
    import('../domain.ts'),
  ]);
  await runDomainCommand(input.root, toDomainArgs(input));
}

export const domainCommand: CliCommand = defineCommand({
  description: 'Configure custom domains',
  summary: 'Configure custom domains for Void projects.',
  subcommands: {
    add: defineCommand({
      description: 'Add a custom domain',
      args: ['<hostname>'],
      options: { project },
      run: runDomain,
    }),
    delete: defineCommand({
      description: 'Remove a custom domain',
      args: ['<hostname>'],
      options: { project },
      run: runDomain,
    }),
    list: defineCommand({
      description: 'List custom domains and status',
      options: { project },
      run: runDomain,
    }),
    status: defineCommand({
      description: 'Check domain verification status',
      summary:
        'Check domain verification status. Prints a rolled-up state with a one-line diagnostic.',
      args: ['<hostname>'],
      options: {
        project,
        verbose: { type: 'boolean', description: 'Also print the raw multi-line status breakdown' },
      },
      run: runDomain,
    }),
  },
});
