import type { CliInput } from './cli-command.ts';
import { parseCliArgs } from './cli-run.ts';
import { voidCommand } from './commands.ts';

export type BuildArgs = {
  subcommand: 'logs';
  buildId?: string;
  follow: boolean;
  output?: string;
  projectName?: string;
};

export function toBuildArgs(input: CliInput): BuildArgs {
  for (const name of ['output', 'project']) {
    if ((input.values[name] as string | undefined)?.trim() === '') {
      throw new Error(`build: --${name} requires a value.`);
    }
  }
  return {
    subcommand: 'logs',
    buildId: input.args.build as string | undefined,
    follow: input.values.follow === true,
    output: input.values.output as string | undefined,
    projectName: input.values.project as string | undefined,
  };
}

export function parseBuildArgs(args: Array<string>): BuildArgs {
  return toBuildArgs(parseCliArgs(voidCommand, ['build', ...args]));
}
