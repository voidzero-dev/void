import { defineCommand } from '../cli-command.ts';
import type { CliCommand, CliInput, CliOption } from '../cli-command.ts';

/** `[project]` or `--project <name>`: the project a connection command acts on. */
const projectOptions = {
  project: {
    type: 'string',
    value: '<name>',
    once: true,
    description: 'Project name (alias for positional)',
  },
} as const satisfies Record<string, CliOption>;

async function runGithub(input: CliInput): Promise<void> {
  const [{ toGithubArgs }, { runGithubCommand }] = await Promise.all([
    import('../github-args.ts'),
    import('../github-cmd.ts'),
  ]);
  await runGithubCommand(input.root, toGithubArgs(input));
}

export const githubCommand: CliCommand = defineCommand({
  description: 'Connect a GitHub repository for automatic deploys',
  subcommands: {
    install: defineCommand({
      description: 'Open the GitHub App install page in your browser',
      run: runGithub,
    }),
    installations: defineCommand({
      description: 'List your GitHub App installations',
      run: runGithub,
    }),
    connect: defineCommand({
      description: 'Connect a repository to a project for auto-deploy',
      summary: 'Connect a repository to a project for automatic deploys.',
      args: ['[project]'],
      options: {
        ...projectOptions,
        installation: { type: 'string', value: '<id>', description: 'GitHub App installation ID' },
        repo: {
          type: 'string',
          value: '<owner/repo>',
          description: 'Repository full name (owner/repo)',
        },
        branch: {
          type: 'string',
          value: '<name>',
          description: 'Branch to deploy from (required in non-interactive mode)',
        },
        executor: {
          type: 'string',
          value: '<type>',
          choices: ['container', 'github_actions'],
          description:
            'Build executor: container (default) | github_actions; prompted interactively when omitted',
        },
        workflow: {
          type: 'string',
          value: '<path>',
          description:
            'Authorized deploy workflow file (default .github/workflows/void-deploy.yml); prompted interactively when using github_actions',
        },
      },
      examples: [
        ['void github connect [project]', 'Connect a repository to a project'],
        [
          'void github connect my-app --installation 42 --repo owner/repo --branch main',
          'Non-interactive connect (all flags explicit)',
        ],
        [
          'void github connect my-app --repo owner/repo --branch main --executor github_actions',
          'Non-interactive connect using the GitHub Actions executor',
        ],
      ],
      run: runGithub,
    }),
    update: defineCommand({
      description: "Update an existing connection's branch, build executor, or deploy workflow",
      args: ['[project]'],
      options: {
        ...projectOptions,
        branch: { type: 'string', value: '<name>', description: 'New branch to deploy from' },
        executor: {
          type: 'string',
          value: '<type>',
          choices: ['container', 'github_actions'],
          description:
            'New build executor: container | github_actions; prompted interactively when omitted',
        },
        workflow: {
          type: 'string',
          value: '<path>',
          description:
            'New authorized deploy workflow file under .github/workflows/; prompted interactively when using github_actions',
        },
      },
      examples: [
        [
          'void github update my-app --executor github_actions',
          'Switch an existing connection to the GitHub Actions executor',
        ],
        ['void github update my-app --branch release', 'Change the deploy branch'],
      ],
      run: runGithub,
    }),
    status: defineCommand({
      description: "Show a project's GitHub connection (repo, branch, executor, workflow)",
      args: ['[project]'],
      options: projectOptions,
      examples: [
        ['void github status', "Show the linked project's connection"],
        ['void github status my-app', 'Show a specific project connection'],
      ],
      run: runGithub,
    }),
    disconnect: defineCommand({
      description: 'Disconnect a project from its GitHub repository',
      args: ['[project]'],
      options: {
        ...projectOptions,
        yes: {
          type: 'boolean',
          short: 'y',
          description: 'Skip the confirmation prompt (required in non-interactive shells)',
        },
      },
      examples: [
        ['void github disconnect', "Disconnect the linked project's repository"],
        [
          'void github disconnect my-app --yes',
          'Disconnect a specific project without confirmation',
        ],
      ],
      run: runGithub,
    }),
    link: defineCommand({ description: 'Link your GitHub account to Void', run: runGithub }),
    join: defineCommand({
      description: "Join your organization's shared GitHub App installations",
      run: runGithub,
    }),
  },
});
