import type { VisitRangeId } from '@void/edge/visit-analytics';
import type { VisitTraffic } from '../analytics-api-types.ts';
import { defineCommand, refuseRepeatedOptions } from '../cli-command.ts';
import type { CliCommand, CliInput, CliOption } from '../cli-command.ts';

const projectOption = {
  project: { type: 'string', value: '<name>', description: 'Project name override' },
} as const satisfies Record<string, CliOption>;

const jsonOption = {
  json: { type: 'boolean', description: 'Print machine-readable output' },
} as const satisfies Record<string, CliOption>;

/** Most project commands that talk to the platform take these two. */
const projectJsonOptions = { ...projectOption, ...jsonOption } as const;

const expiresInOption = {
  'expires-in': {
    type: 'string',
    value: '<days>',
    description: 'Expiry from 1 to 90 days (default: 30)',
  },
} as const satisfies Record<string, CliOption>;

const commentOption = {
  comment: {
    type: 'string',
    value: '<text>',
    dashValue: true,
    description: 'Why (required, up to 4,000 characters)',
  },
} as const satisfies Record<string, CliOption>;

const yesOption = {
  yes: { type: 'boolean', description: 'Start without the prompt' },
} as const satisfies Record<string, CliOption>;

async function runProject(input: CliInput): Promise<void> {
  const [{ toProjectArgs }, { runProjectCommand }] = await Promise.all([
    import('../project-args.ts'),
    import('../project-cmd.ts'),
  ]);
  await runProjectCommand(input.root, toProjectArgs(input));
}

const tokenCommand = defineCommand({
  description: 'Manage project tokens for CI',
  summary: 'Manage revocable tokens for CI that deploy one project or set its secrets.',
  subcommands: {
    create: defineCommand({
      description: 'Create a token that can only deploy, or only set secrets',
      options: {
        ...projectOption,
        name: { type: 'string', value: '<label>', description: 'Token label' },
        secrets: {
          type: 'boolean',
          description: 'The token can only set secrets, not deploy',
        },
        ...expiresInOption,
        ...jsonOption,
      },
      run: runProject,
    }),
    list: defineCommand({
      description: 'List project tokens and what each can do',
      options: projectJsonOptions,
      run: runProject,
    }),
    renew: defineCommand({
      description: 'Replace a token with a new one; the old one stops working',
      args: ['<credential-id>'],
      options: {
        ...projectOption,
        ...expiresInOption,
        ...jsonOption,
      },
      run: runProject,
    }),
    revoke: defineCommand({
      description: 'Revoke a token now',
      args: ['<credential-id>'],
      options: projectJsonOptions,
      run: runProject,
    }),
  },
  examples: [
    [
      'void project token create --name github-actions --expires-in 30',
      'Create a token that deploys from CI',
    ],
    [
      'void project token create --name secrets-job --secrets --expires-in 90',
      'Create a token that sets secrets from CI',
    ],
    ['void project token revoke <id>', 'Revoke a token now'],
  ],
});

// A repeated option is refused in team, zero-trust, security and analytics, where the last
// --reason, --comment or --role silently replacing an earlier one would lose what was typed.
const teamCommand = refuseRepeatedOptions(
  defineCommand({
    description: 'Manage members and project invitations',
    summary: 'Manage members and invitations for Void platform projects.',
    subcommands: {
      list: defineCommand({
        description: 'List project members and roles',
        options: projectOption,
        run: runProject,
      }),
      invite: defineCommand({
        description: 'Invite a registered user by email',
        summary: 'Invite an existing Void platform user by registered email address.',
        args: ['<email>'],
        usage: ['void project team invite <email> --role <role> [--project <name>]'],
        options: {
          role: {
            type: 'string',
            value: '<role>',
            choices: ['reader', 'collaborator', 'admin'],
            description: 'reader, collaborator, or admin',
          },
          ...projectOption,
        },
        run: runProject,
      }),
      invitations: defineCommand({
        description: 'List invitations sent for a project',
        options: projectOption,
        run: runProject,
      }),
      role: defineCommand({
        description: "Change a member's role",
        summary: "Change a member's role to reader, collaborator, or admin.",
        args: ['<user-id>', '<role>'],
        options: projectOption,
        run: runProject,
      }),
      remove: defineCommand({
        description: 'Remove a project member',
        summary: 'Remove a member from the project.',
        args: ['<user-id>'],
        options: projectOption,
        run: runProject,
      }),
      revoke: defineCommand({
        description: 'Revoke a project invitation',
        summary: 'Revoke a pending project invitation.',
        args: ['<invitation-id>'],
        options: projectOption,
        run: runProject,
      }),
      leave: defineCommand({
        description: 'Leave a shared project',
        options: projectOption,
        run: runProject,
      }),
      pending: defineCommand({
        description: 'List invitations awaiting your response',
        summary: 'List invitations on the active platform connection (VOID_API_URL overrides it).',
        run: runProject,
      }),
      accept: defineCommand({
        description: 'Accept your invitation',
        summary:
          'Accept your invitation on the active platform connection, preserving project links.',
        args: ['<invitation-id>'],
        run: runProject,
      }),
      decline: defineCommand({
        description: 'Decline your invitation',
        summary:
          'Decline your invitation on the active platform connection (VOID_API_URL overrides it).',
        args: ['<invitation-id>'],
        run: runProject,
      }),
    },
  }),
);

const zeroTrustCommand = refuseRepeatedOptions(
  defineCommand({
    description: 'Inspect or override Cloudflare Zero Trust protection',
    summary: 'Inspect and manage Zero Trust protection for a Void platform project.',
    subcommands: {
      status: defineCommand({
        description: 'Show desired and effective protection state',
        summary: 'Show desired and effective Zero Trust protection and any open public request.',
        options: projectJsonOptions,
        run: runProject,
      }),
      protect: defineCommand({
        description: 'Protect the project',
        summary: 'Protect the project with the platform Access policy.',
        options: projectJsonOptions,
        run: runProject,
      }),
      public: defineCommand({
        description: 'Make the project public (may wait for a security scan)',
        summary:
          'Make the project public with a managed Access bypass. When the platform scans projects before they go public, the project stays protected until the scan passes.',
        options: projectJsonOptions,
        run: runProject,
      }),
      bypass: defineCommand({
        description: 'Skip the security scan for a waiting request (admin or owner)',
        summary:
          'Skip the security scan for the open public request and make the project public. Not allowed while urgent findings are open. Platform admins are emailed with your reason, and the bypass is recorded.',
        usage: ['void project zero-trust bypass --reason "<text>" [--yes] [options]'],
        options: {
          reason: {
            type: 'string',
            value: '<text>',
            dashValue: true,
            description: 'Why the scan is skipped (required)',
          },
          yes: { type: 'boolean', description: 'Skip the confirmation prompt (needed in CI)' },
          ...projectJsonOptions,
        },
        run: runProject,
      }),
      reconcile: defineCommand({
        description: 'Repair Cloudflare Access configuration drift',
        summary: 'Repair Cloudflare Access configuration drift for the project.',
        options: projectJsonOptions,
        run: runProject,
      }),
      'enable-oauth': defineCommand({
        description: 'Let MCP and CLI clients sign in with OAuth',
        summary:
          'Turn on Cloudflare Access Managed OAuth so MCP servers and CLI clients can sign users in through Access. Only a protected project can turn it on.',
        options: projectJsonOptions,
        run: runProject,
      }),
      'disable-oauth': defineCommand({
        description: 'Turn off Managed OAuth',
        summary: 'Turn off Cloudflare Access Managed OAuth for the project.',
        options: projectJsonOptions,
        run: runProject,
      }),
    },
  }),
);

const securityCommand = refuseRepeatedOptions(
  defineCommand({
    description: 'Review security audit findings and settings',
    summary: 'Review security audit findings, scans, model and budget for a Void platform project.',
    subcommands: {
      status: defineCommand({
        description: 'Show urgent findings, policy, model, budget and last scan',
        options: projectJsonOptions,
        run: runProject,
      }),
      list: defineCommand({
        description: 'List findings',
        options: {
          urgent: { type: 'boolean', description: 'Only urgent findings' },
          state: {
            type: 'string',
            value: '<state>',
            choices: ['open', 'resolved', 'all'],
            description: 'open, resolved or all (default: open)',
          },
          severity: {
            type: 'string',
            value: '<level>',
            choices: ['critical', 'high', 'medium', 'low', 'informational'],
            description: 'critical, high, medium, low or informational',
          },
          leads: { type: 'boolean', description: 'Include leads that need a human look' },
          format: {
            type: 'string',
            choices: ['text', 'sarif'],
            description: 'sarif prints a SARIF 2.1.0 file for code scanning tools (default: text)',
          },
          ...projectJsonOptions,
        },
        run: runProject,
      }),
      show: defineCommand({
        description: 'Show one finding with its history',
        args: ['<F-id>'],
        options: projectJsonOptions,
        run: runProject,
      }),
      comment: defineCommand({
        description: 'Add a comment (collaborator or higher)',
        args: ['<F-id>', '<text>'],
        dashArgs: ['text'],
        options: projectJsonOptions,
        run: runProject,
      }),
      resolve: defineCommand({
        description: 'Resolve findings with --reason and --comment',
        args: ['<F-id...>'],
        usage: [
          'void project security resolve <F-id...> --reason <reason> --comment <text> [options]',
        ],
        options: {
          reason: {
            type: 'string',
            value: '<reason>',
            choices: ['fixed', 'false-positive', 'accepted-risk'],
            description: 'fixed, false-positive or accepted-risk (required)',
          },
          ...commentOption,
          ...projectJsonOptions,
        },
        run: runProject,
      }),
      reopen: defineCommand({
        description: 'Reopen a resolved finding with --comment',
        args: ['<F-id>'],
        usage: ['void project security reopen <F-id> --comment <text> [options]'],
        options: { ...commentOption, ...projectJsonOptions },
        run: runProject,
      }),
      severity: defineCommand({
        description: 'Set the severity of an open finding with --comment',
        summary:
          'Set the severity of an open finding with --comment. Pass scan as the level to use the scan value again.',
        args: ['<F-id>', '<level>'],
        usage: ['void project security severity <F-id> <level|scan> --comment <text> [options]'],
        options: { ...commentOption, ...projectJsonOptions },
        run: runProject,
      }),
      scans: defineCommand({
        description: 'Show scan history',
        options: {
          limit: { type: 'string', value: '<n>', description: 'How many scans, 1 to 100' },
          ...projectJsonOptions,
        },
        run: runProject,
      }),
      scan: defineCommand({
        description:
          'Scan the live deployment, or its next part while it is reviewed in parts (asks first; it costs money)',
        options: {
          ...yesOption,
          'client-assets': {
            type: 'boolean',
            description: 'Also review client bundle sources from their source maps',
          },
          ...projectJsonOptions,
        },
        run: runProject,
      }),
      check: defineCommand({
        description:
          'Scan the git-tracked code in this folder before you deploy (asks first; uploads it), or show an earlier check',
        args: ['[check-id]'],
        options: {
          ...yesOption,
          'no-wait': { type: 'boolean', description: 'Queue it and return without waiting' },
          ...projectJsonOptions,
        },
        run: runProject,
      }),
      model: defineCommand({
        description: 'Show or set the scan model',
        args: ['[id]'],
        options: {
          default: { type: 'boolean', description: 'Use the platform default model' },
          'accept-provider-notice': {
            type: 'boolean',
            description: 'Accept the third-party provider notice',
          },
          ...projectJsonOptions,
        },
        run: runProject,
      }),
      budget: defineCommand({
        description: "Show or set this project's monthly scan budget",
        options: {
          usd: { type: 'string', value: '<amount>', description: 'Monthly cap in dollars' },
          off: { type: 'boolean', description: "Clear this project's own cap" },
          ...projectJsonOptions,
        },
        run: runProject,
      }),
      open: defineCommand({
        description: 'Open the read-only security page (link works for 15 minutes)',
        options: projectJsonOptions,
        run: runProject,
      }),
    },
    examples: [
      ['void project security list --urgent', 'Show findings to fix first'],
      [
        'void project security resolve F-12 --reason fixed --comment "Bound params in 4e1b9a3"',
        'Resolve a finding',
      ],
      ['void project security check', 'Check the code in this folder before you deploy it'],
    ],
  }),
);

const analyticsCommand = refuseRepeatedOptions(
  defineCommand({
    description: 'Show page views, top pages, referrers, and AI & bot traffic',
    summary:
      'Show page views for a project hosted on a Void platform: totals, a trend line, top pages, referrers, countries, devices, browsers, and AI & bots. `--by` instead lists views per path, user agent, or both. `on` and `off` start or stop collecting page views. For a direct Cloudflare deploy it reads your zone analytics instead: page loads only, no referrers, up to 30d, and only for custom domains and zone routes. There, `--traffic human` drops only bots Cloudflare verified from the top lists, and `bots` shows only those; the human count also leaves out bots Void recognizes by user agent.',
    options: {
      range: {
        type: 'string',
        value: '<range>',
        choices: ['24h', '7d', '30d', '90d'] satisfies ReadonlyArray<VisitRangeId>,
        description: 'Time range: 24h|7d|30d|90d (default: 7d; 90d is Void hosting only)',
      },
      host: {
        type: 'string',
        value: '<host>',
        description: 'Only count views of one of the project hosts',
      },
      path: {
        type: 'string',
        value: '<path>',
        description: 'Only count views of one page, such as /pricing',
      },
      traffic: {
        type: 'string',
        value: '<kind>',
        choices: ['human', 'bots', 'all'] satisfies ReadonlyArray<VisitTraffic>,
        description: 'Top lists count human|bots|all (default: human); totals show both',
      },
      by: {
        type: 'string',
        value: '<columns>',
        description: 'List views per path|ua|path,ua instead of the report',
      },
      limit: {
        type: 'string',
        value: '<n>',
        description: 'Rows of the --by list, 1-1000 (default: 100)',
      },
      ...projectJsonOptions,
    },
    examples: [
      ['void project analytics --range 30d', 'Show the last 30 days'],
      ['void project analytics --traffic bots', 'See which pages AI & bots read'],
      ['void project analytics --by path,ua --traffic all', 'See which user agents read each page'],
      ['void project analytics off', 'Stop collecting page views'],
    ],
    subcommands: {
      on: defineCommand({
        description: 'Start collecting page views',
        options: projectJsonOptions,
        run: runProject,
      }),
      off: defineCommand({
        description: 'Stop collecting page views',
        options: projectJsonOptions,
        run: runProject,
      }),
    },
    run: runProject,
  }),
);

const durableObjectOptions = {
  project: { ...projectOption.project, once: true },
  ...jsonOption,
} as const;

const durableObjectsCommand = defineCommand({
  description: 'List Durable Object classes and delete unused ones',
  summary:
    'List the Durable Object classes a Void platform stores for a project, and permanently delete ones the live deployment no longer uses.',
  subcommands: {
    list: defineCommand({
      description: 'List classes, show which are unused, and how many the project can have',
      options: durableObjectOptions,
      run: runProject,
    }),
    delete: defineCommand({
      description: 'Permanently delete an unused class and its data (admin or owner)',
      summary:
        'Permanently delete a class the live deployment does not use, with all its data. Older deployments that use it can no longer be rolled back to. There is no undo.',
      args: ['<class>'],
      options: {
        yes: { type: 'boolean', description: 'Skip the confirmation prompt (needed in CI)' },
        ...durableObjectOptions,
      },
      run: runProject,
    }),
  },
  examples: [
    ['void project durable-objects list', 'Find classes the app no longer uses'],
    ['void project durable-objects delete LobbyWs', 'Delete one and everything it stored'],
  ],
});

export const projectCommand: CliCommand = defineCommand({
  description: 'Manage Void projects and deployments',
  subcommands: {
    status: defineCommand({
      description: 'Show deployments for a project',
      args: ['[name]'],
      examples: [['void project status my-app', 'Show deployments for a project']],
      run: runProject,
    }),
    link: defineCommand({
      description: 'Link this directory to a project',
      summary: 'Link this directory to a Void project.',
      args: ['[name]'],
      examples: [['void project link my-app', 'Link this directory to a Void project']],
      run: runProject,
    }),
    list: defineCommand({ description: 'List your projects', run: runProject }),
    token: tokenCommand,
    team: teamCommand,
    'zero-trust': zeroTrustCommand,
    security: securityCommand,
    'durable-objects': durableObjectsCommand,
    logs: defineCommand({
      description: 'Show runtime logs from the deployed project',
      options: {
        filter: {
          type: 'string',
          value: '<text>',
          description: 'Substring search over log messages',
        },
        level: {
          type: 'string',
          value: '<level>',
          choices: ['error', 'warn', 'info', 'log', 'debug', 'all'],
          description: 'Filter by level: error|warn|info|log|debug|all (default: all)',
        },
        range: {
          type: 'string',
          value: '<range>',
          description: 'Time range to query (default: 1h)',
        },
        deployment: { type: 'string', value: '<id>', description: 'Limit logs to one deployment' },
      },
      examples: [
        ['void project logs --range 30m', 'Show recent project logs'],
        ['void project logs --level error', 'Show only error-level entries and exceptions'],
        ['void project logs --filter websocket', 'Substring search over log messages'],
      ],
      run: runProject,
    }),
    analytics: analyticsCommand,
    requests: defineCommand({
      description: 'Show recent requests (status, timing, path, user agent)',
      summary:
        'Show recent requests, newest last: time, method, status, type, duration, host and path, and user agent. Surfaces 5xx that the edge router generated itself and requests to static/SPA projects that never invoke a worker — neither of which appears in `project logs`.',
      options: {
        status: {
          type: 'string',
          value: '<filter>',
          description: 'Filter by status: a class like 5xx or an exact code like 500',
        },
        range: {
          type: 'string',
          value: '<range>',
          description: 'Time range to query (default: 1h, max 7d)',
        },
        limit: {
          type: 'string',
          value: '<n>',
          description: 'Show up to n of the newest requests, 1-500 (default: 200)',
        },
        json: { type: 'boolean', description: 'Print the request rows as JSON' },
      },
      examples: [
        [
          'void project requests --status 5xx',
          'Show recent server-error responses, including edge-generated ones',
        ],
        ['void project requests --range 24h', 'Show all request traffic in the last day'],
      ],
      run: runProject,
    }),
    rollback: defineCommand({
      description: 'Roll back to a previous deployment',
      args: ['[deployId]'],
      options: {
        platform: {
          type: 'string',
          choices: ['cloudflare'],
          prompt: true,
          description: 'Roll back the Cloudflare Worker after a one-off Cloudflare deploy',
        },
      },
      run: runProject,
    }),
    preview: defineCommand({
      description: 'Manage Cloudflare Previews made with void deploy --preview',
      subcommands: {
        delete: defineCommand({
          description: 'Delete a Cloudflare Preview made with void deploy --preview',
          summary:
            'Delete a Cloudflare Preview made with void deploy --preview, and all its deployments. Production is unchanged.',
          args: ['<name>'],
          options: {
            platform: {
              type: 'string',
              choices: ['cloudflare'],
              description: 'Delete it after a one-off Cloudflare deploy',
            },
          },
          examples: [
            [
              'void project preview delete pr-64 --platform cloudflare',
              'Remove a pull request preview',
            ],
          ],
          run: runProject,
        }),
      },
    }),
    cancel: defineCommand({
      description: 'Cancel an active deployment',
      args: ['[deployId]'],
      run: runProject,
    }),
    delete: defineCommand({
      description: 'Delete a project and all its resources',
      args: ['[name]'],
      options: {
        force: { type: 'boolean', short: 'f', description: 'Delete without confirmation' },
      },
      examples: [['void project delete my-app', 'Delete a project']],
      run: runProject,
    }),
    'purge-cache': defineCommand({
      description: 'Purge all cached pages (Void platform)',
      summary: 'Purge all cached pages for a Void platform project.',
      options: projectOption,
      run: runProject,
    }),
  },
});
