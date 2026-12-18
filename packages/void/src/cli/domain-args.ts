import type { CliInput } from './cli-command.ts';

export type DomainArgs = { projectSlug?: string; verbose?: boolean } & (
  | { subcommand: 'list'; hostname?: string }
  | { subcommand: 'add' | 'delete' | 'status'; hostname: string }
);

export function toDomainArgs(input: CliInput): DomainArgs {
  const subcommand = input.path[1] as DomainArgs['subcommand'];
  const projectSlug = input.values.project as string | undefined;
  const verbose = input.values.verbose === true;
  return subcommand === 'list'
    ? { subcommand, projectSlug, verbose }
    : { subcommand, hostname: input.args.hostname as string, projectSlug, verbose };
}
