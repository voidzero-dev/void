import type { CliInput } from './cli-command.ts';
import { parseCliArgs } from './cli-run.ts';
import { voidCommand } from './commands.ts';
import type { SubcommandDef } from './subcommand-prompt.ts';

type Executor = 'container' | 'github_actions';

export type GithubArgs =
  | { subcommand: 'install' }
  | { subcommand: 'installations' }
  | { subcommand: 'link' }
  | { subcommand: 'join' }
  | {
      subcommand: 'connect';
      projectName: string;
      installationId?: string;
      repo?: string;
      branch?: string;
      executor?: Executor;
      workflowPath?: string;
    }
  | {
      subcommand: 'update';
      projectName: string;
      branch?: string;
      executor?: Executor;
      workflowPath?: string;
    }
  | {
      subcommand: 'status';
      projectName: string;
    }
  | {
      subcommand: 'disconnect';
      projectName: string;
      yes?: boolean;
    };

/**
 * `[project]` and `--project <name>` name the same project, so only one may be given.
 * Values must not be blank and arrive untrimmed unless a command trims them.
 */
export function toGithubArgs(input: CliInput): GithubArgs {
  const subcommand = input.path[1] as GithubArgs['subcommand'];
  const values = input.values as Record<string, string | boolean | undefined>;
  for (const [name, value] of Object.entries(values)) {
    if (typeof value === 'string' && value.trim() === '') {
      throw new Error(`github: --${name} requires a value.`);
    }
  }
  if (
    subcommand === 'install' ||
    subcommand === 'installations' ||
    subcommand === 'link' ||
    subcommand === 'join'
  ) {
    return { subcommand };
  }

  const positional = input.args.project as string | undefined;
  const option = values.project as string | undefined;
  if (positional !== undefined && option !== undefined) {
    throw new Error(`github: Unexpected argument '${option}'.`);
  }
  const projectName = positional ?? option ?? '';
  const branch = values.branch as string | undefined;
  const executor = values.executor as Executor | undefined;
  const workflow = values.workflow as string | undefined;
  const installationId = values.installation as string | undefined;
  const repo = values.repo as string | undefined;

  switch (subcommand) {
    case 'connect':
      return {
        subcommand,
        projectName,
        ...(installationId !== undefined && { installationId }),
        ...(repo !== undefined && { repo }),
        ...(branch !== undefined && { branch }),
        ...(executor !== undefined && { executor }),
        ...(workflow !== undefined && { workflowPath: workflow.trim() }),
      };
    case 'update':
      return {
        subcommand,
        projectName,
        // Trimmed so the no-op check and the PATCH both use the canonical branch name.
        ...(branch !== undefined && { branch: branch.trim() }),
        ...(executor !== undefined && { executor }),
        ...(workflow !== undefined && { workflowPath: workflow.trim() }),
      };
    case 'status':
      return { subcommand, projectName };
    case 'disconnect':
      return { subcommand, projectName, yes: values.yes === true };
  }
}

export function parseGithubArgs(args: Array<string>): GithubArgs {
  return toGithubArgs(parseCliArgs(voidCommand, ['github', ...args]));
}

/** Temporary: cli-legacy.ts still imports this, though it no longer routes `void github`. */
export const githubSubcommands: Array<SubcommandDef> = [];
