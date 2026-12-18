import { defineCommand } from '../cli-command.ts';
import type { CliCommand } from '../cli-command.ts';

export const buildCommand: CliCommand = defineCommand({
  description: 'Inspect remote builds',
  subcommands: {
    logs: defineCommand({
      description: 'Stream, tail, or download logs for a build',
      args: ['[build]'],
      options: {
        follow: { type: 'boolean', short: 'f', description: 'Live-tail until the build finishes' },
        output: {
          type: 'string',
          short: 'o',
          value: '<file>',
          description: 'Write logs to a file instead of stdout',
        },
        project: {
          type: 'string',
          short: 'p',
          value: '<slug>',
          description: 'Target project (else linked / VOID_PROJECT)',
        },
      },
      examples: [
        ['void build logs', "Print the latest build's logs"],
        ['void build logs -f', 'Follow the latest build until it finishes'],
        ['void build logs bld_123 -o build.log', "Download a build's logs to a file"],
      ],
      run: async (input) => {
        const [{ toBuildArgs }, { runBuildCommand }] = await Promise.all([
          import('../build-args.ts'),
          import('../build-cmd.ts'),
        ]);
        await runBuildCommand(input.root, toBuildArgs(input));
      },
    }),
  },
});
