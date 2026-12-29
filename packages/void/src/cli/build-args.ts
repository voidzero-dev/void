import type { CliInput } from './cli-command.ts';

export type BuildArgs = {
  subcommand: 'logs';
  buildId?: string;
  follow: boolean;
  output?: string;
  projectName?: string;
};

export function toBuildArgs(input: CliInput): BuildArgs {
  return {
    subcommand: 'logs',
    buildId: input.args.build as string | undefined,
    follow: input.values.follow === true,
    output: input.values.output as string | undefined,
    projectName: input.values.project as string | undefined,
  };
}
