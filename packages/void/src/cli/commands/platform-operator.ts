// `void platform <group> <command>`: the platform administration commands. Each sends one request
// to the platform's operator API. `operator-args.ts` maps a parsed command to its request.

import { defineCommand, refuseRepeatedOptions } from '../cli-command.ts';
import type { CliCommand, CliInput, CliOption } from '../cli-command.ts';

async function runOperator(input: CliInput): Promise<void> {
  const [{ toOperatorArgs }, { runOperatorCommand }] = await Promise.all([
    import('../operator-args.ts'),
    import('../operator-cmd.ts'),
  ]);
  await runOperatorCommand(toOperatorArgs(input));
}

/** Every operator command: which platform to ask, and how to print the answer. */
const OPERATOR_OPTIONS = {
  connection: {
    type: 'string',
    value: '<slug-or-url>',
    description:
      'Choose a registered connection; otherwise use VOID_API_URL or the active connection',
  },
  json: {
    type: 'boolean',
    description: 'Write structured JSON to stdout (JSON Lines while following logs)',
  },
} satisfies Record<string, CliOption>;

/** A request that acts without changing anything, such as a probe. */
const OPERATOR_ACTION_OPTIONS = {
  timeout: {
    type: 'string',
    value: '<seconds>',
    description: 'Mutation deadline (default 300 seconds; maximum 3600 seconds)',
  },
} satisfies Record<string, CliOption>;

/** A change: previewed first, then applied once confirmed. */
const OPERATOR_CHANGE_OPTIONS = {
  plan: { type: 'boolean', description: 'Validate and preview without changing anything' },
  yes: {
    type: 'boolean',
    description: 'Apply after preview without prompting; required in unattended scripts',
  },
  ...OPERATOR_ACTION_OPTIONS,
} satisfies Record<string, CliOption>;

const OPERATOR_PAGE_OPTIONS = {
  limit: { type: 'string', value: '<number>', description: 'Maximum 100 records per page' },
  page: { type: 'string', value: '<number>', description: 'One-based page number' },
} satisfies Record<string, CliOption>;

/** Log reads page with a cursor, not page numbers. */
const OPERATOR_LOG_LIMIT_OPTIONS = {
  limit: { type: 'string', value: '<number>', description: 'Maximum 500 log records' },
} satisfies Record<string, CliOption>;

const OPERATOR_GROUP_HINT = 'Operator commands';

type PlatformOperatorGroup =
  | 'auth'
  | 'user'
  | 'project'
  | 'zero-trust'
  | 'security'
  | 'deployment'
  | 'build'
  | 'bindings'
  | 'signup'
  | 'invitation'
  | 'system'
  | 'custom-domains'
  | 'email'
  | 'worker';

const operatorGroups: Record<PlatformOperatorGroup, CliCommand> = {
  auth: defineCommand({
    description: 'Administer platform auth',
    summary:
      'Administer platform auth. Operator credentials are separate from deployment credentials.',
    prompt: { hint: OPERATOR_GROUP_HINT },
    subcommands: {
      login: defineCommand({
        description: 'Sign in as a platform administrator',
        options: {
          ...OPERATOR_OPTIONS,
          provider: { type: 'string', description: 'OAuth provider' },
          'token-stdin': {
            type: 'boolean',
            description:
              'Read a full API session from stdin for explicit operator session exchange',
          },
        },
        run: runOperator,
      }),
      logout: defineCommand({
        description: 'Revoke the current operator session and remove its local credential',
        options: OPERATOR_OPTIONS,
        run: runOperator,
      }),
      status: defineCommand({
        description: 'Inspect operator identity, expiry, and capabilities',
        options: OPERATOR_OPTIONS,
        run: runOperator,
      }),
      token: defineCommand({
        description: 'Print an operator token; exchange an API session with --token-stdin',
        options: {
          ...OPERATOR_OPTIONS,
          'token-stdin': {
            type: 'boolean',
            description:
              'Read a full API session from stdin for explicit operator session exchange',
          },
        },
        run: runOperator,
      }),
    },
  }),
  user: defineCommand({
    description: 'Administer platform user',
    summary:
      'Administer platform user. Operator credentials are separate from deployment credentials.',
    prompt: { hint: 'Inspect users and change platform roles or plans' },
    subcommands: {
      list: defineCommand({
        description: 'List users',
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_PAGE_OPTIONS,
          search: { type: 'string', description: 'Search login or email' },
        },
        run: runOperator,
      }),
      show: defineCommand({
        description: 'Inspect a user, usage, and projects',
        args: ['<id>'],
        options: OPERATOR_OPTIONS,
        run: runOperator,
      }),
      role: defineCommand({
        description: 'Grant or remove platform administrator access',
        args: ['<id>', '<role>'],
        usage: ['void platform user role <id> <admin|user> [options]'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      plan: defineCommand({
        description: 'Change a user plan',
        args: ['<id>', '<plan>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      suspend: defineCommand({
        description: 'Suspend a user and their projects',
        args: ['<id>'],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          reason: { type: 'string', description: 'Reason for suspension' },
        },
        run: runOperator,
      }),
      'sign-out': defineCommand({
        description: 'End every login session of a user',
        args: ['<id>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      restore: defineCommand({
        description: 'Restore a suspended user',
        args: ['<id>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      delete: defineCommand({
        description: 'Delete a user and all owned resources',
        args: ['<id>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
    },
  }),
  project: defineCommand({
    description: 'Administer platform project',
    summary:
      'Administer platform project. Operator credentials are separate from deployment credentials.',
    prompt: { hint: 'Inspect, normalize, transfer, or remove projects' },
    subcommands: {
      list: defineCommand({
        description: 'List tenant projects',
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_PAGE_OPTIONS,
          user: { type: 'string', description: 'Owner user ID' },
          search: { type: 'string', description: 'Search projects' },
        },
        run: runOperator,
      }),
      show: defineCommand({
        description: 'Inspect a project, its resources, and its effective AI Gateway logging',
        args: ['<id>'],
        options: OPERATOR_OPTIONS,
        run: runOperator,
      }),
      'audit-log': defineCommand({
        description:
          "Read a project's audit log: who changed its team, secrets, security settings, or deleted it",
        args: ['<id>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_PAGE_OPTIONS },
        run: runOperator,
      }),
      delete: defineCommand({
        description: 'Delete a project and its resources',
        args: ['<id>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      normalize: defineCommand({
        description: 'Verify and normalize legacy project deployment and queue identities',
        args: ['<id>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      'ai-logging': defineCommand({
        description:
          'Set AI Gateway logging (inherit, off, metadata, or full); new AI requests normally follow it within 2 minutes',
        args: ['<id>', '<mode>'],
        usage: [
          'void platform project ai-logging <project-id> <inherit|off|metadata|full> [options]',
        ],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      'browser-rate': defineCommand({
        description:
          'Set the Browser Run requests an app may make in 10 seconds (inherit, 0 for unlimited, 1, or 300); applies within 2 minutes',
        args: ['<id>', '<rate>'],
        usage: ['void platform project browser-rate <project-id> <inherit|0|1|300> [options]'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      owner: defineCommand({
        description: 'Transfer project ownership to another registered user',
        args: ['<id>', '<userId>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
    },
  }),
  'zero-trust': defineCommand({
    description: 'Administer platform zero-trust',
    summary:
      'Administer platform zero-trust. Operator credentials are separate from deployment credentials.',
    prompt: { hint: 'Configure Access protection and project overrides' },
    subcommands: {
      status: defineCommand({
        description: 'Inspect saved platform Zero Trust configuration and project state counts',
        options: {
          ...OPERATOR_OPTIONS,
          check: {
            type: 'boolean',
            description:
              'Also check the saved settings against Cloudflare Access (several API calls)',
          },
        },
        run: runOperator,
      }),
      requests: defineCommand({
        description:
          'List the requests to make a project public that wait for a platform administrator',
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_PAGE_OPTIONS },
        run: runOperator,
      }),
      configure: defineCommand({
        description: 'Configure and reconcile project Zero Trust protection',
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          'identity-providers': {
            type: 'string',
            description: 'Comma-separated Access identity provider IDs',
          },
          policies: { type: 'string', description: 'Comma-separated reusable Access policy IDs' },
          'existing-projects': {
            type: 'string',
            choices: ['protected', 'public'],
            description: 'Required when enabling: protected or public for existing projects',
          },
          'public-approval': {
            type: 'string',
            choices: ['admin', 'project'],
            description: 'Who turns a project public: admin (platform administrators) or project',
          },
          'token-stdin': {
            type: 'boolean',
            description: 'Read the Access management API token from stdin',
          },
          'protect-new-projects': {
            type: 'boolean',
            description: 'Protect newly created projects (the default for a first configuration)',
          },
          'public-new-projects': {
            type: 'boolean',
            description: 'Make newly created projects public',
          },
          'public-apps': {
            type: 'boolean',
            description: 'Manage public app rules without identity policies',
          },
        },
        run: runOperator,
      }),
      reconcile: defineCommand({
        description: 'Repair platform and project Access configuration drift',
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      disable: defineCommand({
        description: 'Remove Void-managed Access applications and make projects public',
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      'project-status': defineCommand({
        description: 'Inspect one project Zero Trust override and effective state',
        args: ['<id>'],
        options: OPERATOR_OPTIONS,
        run: runOperator,
      }),
      'project-protect': defineCommand({
        description: 'Protect one project, overriding the platform default',
        args: ['<id>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      'project-public': defineCommand({
        description: 'Make one project public, overriding the platform default',
        args: ['<id>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      'project-reconcile': defineCommand({
        description: 'Repair Access configuration drift for one project',
        args: ['<id>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
    },
  }),
  security: defineCommand({
    description: 'Administer platform security',
    summary:
      'Administer platform security. Operator credentials are separate from deployment credentials.',
    prompt: { hint: OPERATOR_GROUP_HINT },
    subcommands: {
      status: defineCommand({
        description:
          'Inspect capability, last probe, policy, queue depth, running scans and month totals',
        options: OPERATOR_OPTIONS,
        run: runOperator,
      }),
      probe: defineCommand({
        description: 'Run the entitlement probe (checks Containers, Workers AI and model hosts)',
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_ACTION_OPTIONS },
        run: runOperator,
      }),
      policy: defineCommand({
        description:
          'Set the scan mode (disabled, public, all or selected), or one project’s own scan rule',
        args: ['<mode>'],
        usage: [
          'void platform security policy <disabled|public|all|selected> [options]',
          'void platform security policy --project <project-id> <inherit|always|never> [options]',
        ],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          project: {
            type: 'string',
            description:
              'Project id whose own rule to set: inherit follows the mode, always scans it (and selects it under selected), never skips it',
          },
        },
        run: runOperator,
      }),
      models: defineCommand({
        description:
          'Set the default model, block or unblock models, or save your own OpenAI or Anthropic key',
        usage: [
          'void platform security models [--default <id>] [--block <id,…>] [--unblock <id,…>] [--accept-provider-notice] [options]',
          'void platform security models --provider <openai|anthropic> (--key-stdin | --remove-key) [options]',
        ],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          default: { type: 'string', description: 'Default model id' },
          block: { type: 'string', description: 'Comma-separated model ids to block' },
          unblock: { type: 'string', description: 'Comma-separated model ids to unblock' },
          provider: {
            type: 'string',
            choices: ['openai', 'anthropic'],
            description:
              'openai or anthropic: the provider whose key --key-stdin or --remove-key changes',
          },
          'accept-provider-notice': {
            type: 'boolean',
            description: 'Accept the current provider notice (needed for a third-party model)',
          },
          'key-stdin': {
            type: 'boolean',
            description:
              'Read your own provider API key from stdin; scans with that provider bill to it',
          },
          'remove-key': {
            type: 'boolean',
            description: 'Remove your saved provider key; scans go back to Unified Billing credits',
          },
        },
        run: runOperator,
      }),
      limits: defineCommand({
        description:
          'Set scan limits: concurrent scans, the time one scan may run, its input and output tokens, its model calls and its spend limit',
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          concurrency: { type: 'string', description: 'Scans that run at once (1 to 10)' },
          'scan-timeout': { type: 'string', description: 'Minutes one scan may run (5 to 60)' },
          'scan-input-tokens': {
            type: 'string',
            description: 'Input tokens one scan may send, cached ones included (50000 to 20000000)',
          },
          'scan-output-tokens': {
            type: 'string',
            description: 'Output tokens one scan may receive (5000 to 200000)',
          },
          'scan-calls': {
            type: 'string',
            description: 'Model calls one scan may make (10 to 500)',
          },
          'scan-usd': {
            type: 'string',
            description:
              'Spend limit of one scan in USD (0.01 to 12), or auto to price it from the token limits',
          },
        },
        run: runOperator,
      }),
      budget: defineCommand({
        description:
          'Show the monthly caps and this month’s spend, or set the platform cap, the default project cap or one project’s limit',
        usage: [
          'void platform security budget [--platform-usd <n> | --platform-off] [--project-default-usd <n>] [--project-caps <on|off>] [--project <project-id> (--usd <n> | --clear)] [options]',
        ],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          'platform-usd': {
            type: 'string',
            description: 'Platform cap in USD per month (turns the cap on)',
          },
          'project-default-usd': {
            type: 'string',
            description: 'Default project cap in USD per month (turns project caps on)',
          },
          'project-caps': {
            type: 'string',
            choices: ['on', 'off'],
            description: 'on applies the saved default to every project; off removes it',
          },
          project: {
            type: 'string',
            description: 'Project id whose limit to change (use with --usd or --clear)',
          },
          usd: { type: 'string', description: 'That project’s limit in USD per month, any amount' },
          'platform-off': { type: 'boolean', description: 'Turn the platform cap off' },
          clear: {
            type: 'boolean',
            description: 'Remove the project’s limit (the default applies again)',
          },
        },
        run: runOperator,
      }),
      findings: defineCommand({
        description: 'List findings across projects, oldest first',
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_PAGE_OPTIONS,
          project: { type: 'string', description: 'Project id or slug' },
          state: {
            type: 'string',
            choices: ['open', 'resolved', 'all'],
            description: 'open, resolved or all',
          },
          severity: {
            type: 'string',
            choices: ['critical', 'high', 'medium', 'low', 'informational'],
            description: 'critical, high, medium, low or informational',
          },
          format: {
            type: 'string',
            choices: ['sarif'],
            description: 'sarif prints every matching finding as a SARIF 2.1.0 log',
          },
          urgent: {
            type: 'boolean',
            description: 'Only open critical or high findings that are confirmed',
          },
        },
        run: runOperator,
      }),
      show: defineCommand({
        description: 'Show findings of a project, by comma-separated finding ids',
        args: ['<id>', '<fid>'],
        usage: ['void platform security show <project-id> <finding-id,…> [options]'],
        options: OPERATOR_OPTIONS,
        run: runOperator,
      }),
      resolve: defineCommand({
        description: 'Resolve findings as an installation admin',
        args: ['<id>', '<fid>'],
        usage: [
          'void platform security resolve <project-id> <finding-id,…> --reason <fixed|false-positive|accepted-risk> --comment <text> [options]',
        ],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          reason: {
            type: 'string',
            value: '<fixed|false-positive|accepted-risk>',
            description: 'fixed, false-positive or accepted-risk',
          },
          comment: { type: 'string', description: 'Why (required)' },
        },
        run: runOperator,
      }),
      reopen: defineCommand({
        description: 'Reopen resolved findings as an installation admin',
        args: ['<id>', '<fid>'],
        usage: [
          'void platform security reopen <project-id> <finding-id,…> --comment <text> [options]',
        ],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          comment: { type: 'string', description: 'Why (required)' },
        },
        run: runOperator,
      }),
      comment: defineCommand({
        description: 'Add a comment to findings as an installation admin',
        args: ['<id>', '<fid>', '<text>'],
        usage: ['void platform security comment <project-id> <finding-id,…> <text> [options]'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      model: defineCommand({
        description: 'Set one project’s scan model, or go back to the platform default',
        args: ['<id>', '[model]'],
        usage: ['void platform security model <project-id> <model-id|--default> [options]'],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          default: { type: 'boolean', description: 'Use the platform default model' },
          'accept-provider-notice': {
            type: 'boolean',
            description: 'Accept the current provider notice (needed for a third-party model)',
          },
        },
        run: runOperator,
      }),
      scans: defineCommand({
        description: 'List scans across projects, newest first, with month totals',
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_PAGE_OPTIONS,
          project: { type: 'string', description: 'Project id or slug' },
          status: {
            type: 'string',
            description: 'Scan status, such as failed, refused or running',
          },
          trigger: {
            type: 'string',
            choices: ['gate'],
            description: 'gate for public-request scans',
          },
        },
        run: runOperator,
      }),
      rescan: defineCommand({
        description:
          'Scan the live deployment, or its next part while it is reviewed in parts (asks first; it can cost real money)',
        args: ['<id>'],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          'client-assets': {
            type: 'boolean',
            description: 'Also read the sources of the client bundles from their source maps',
          },
        },
        run: runOperator,
      }),
      backfill: defineCommand({
        description:
          'Scan every live deployment that was never scanned (asks first; it can cost real money)',
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      sweeps: defineCommand({
        description: 'Turn scheduled full sweeps of every live app on or off',
        args: ['<state>'],
        usage: ['void platform security sweeps <on|off> [--every-days <n>] [options]'],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          'every-days': {
            type: 'string',
            description: 'Days between two sweeps of one project (7 to 90, default 30)',
          },
        },
        run: runOperator,
      }),
      fallback: defineCommand({
        description:
          'Re-scan once on the @cf default after a third-party scan is refused, fails or times out',
        args: ['<state>'],
        usage: ['void platform security fallback <on|off> [options]'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      digest: defineCommand({
        description: 'Turn the weekly security summary email to installation admins on or off',
        args: ['<state>'],
        usage: ['void platform security digest <on|off> [options]'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      webhook: defineCommand({
        description:
          'Send signed security events (ids and counts only) to an https URL, or turn it off',
        args: ['<url>'],
        usage: ['void platform security webhook <https-url|off> [options]'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      cancel: defineCommand({
        description: 'Cancel a waiting or running scan',
        args: ['<sid>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      'public-gate': defineCommand({
        description: 'Turn “Scan before a project goes public” on or off',
        args: ['<state>'],
        usage: ['void platform security public-gate <on|off> [options]'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      'public-requests': defineCommand({
        description: 'List public requests across projects, longest waiting first',
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_PAGE_OPTIONS,
          project: { type: 'string', description: 'Project id or slug' },
          state: { type: 'string', description: 'open, closed, all or one request state' },
        },
        run: runOperator,
      }),
      bypass: defineCommand({
        description: 'Bypass the gate scan of a project’s public request',
        args: ['<id>'],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          reason: {
            type: 'string',
            description: 'Why the scan is skipped (required, up to 4,000 characters)',
          },
        },
        run: runOperator,
      }),
      bypasses: defineCommand({
        description: 'List bypass records, newest first',
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_PAGE_OPTIONS,
          project: { type: 'string', description: 'Project id or slug' },
        },
        run: runOperator,
      }),
    },
  }),
  deployment: defineCommand({
    description: 'Administer platform deployment',
    summary:
      'Administer platform deployment. Operator credentials are separate from deployment credentials.',
    prompt: { hint: OPERATOR_GROUP_HINT },
    subcommands: {
      list: defineCommand({
        description: 'List tenant deployments',
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_PAGE_OPTIONS,
          project: { type: 'string', description: 'Project ID' },
          search: { type: 'string', description: 'Search deployments' },
          status: { type: 'string', description: 'Deployment status' },
        },
        run: runOperator,
      }),
      show: defineCommand({
        description: 'Inspect a deployment',
        args: ['<id>'],
        options: OPERATOR_OPTIONS,
        run: runOperator,
      }),
      cancel: defineCommand({
        description: 'Cancel a deployment',
        args: ['<id>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      'migrate-assets': defineCommand({
        description: 'Copy and verify legacy deployment assets in scoped R2 storage',
        args: ['<id>'],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          cursor: {
            type: 'string',
            description: 'Resume from the last successful asset migration cursor',
          },
        },
        run: runOperator,
      }),
      logs: defineCommand({
        description: 'Read runtime logs (JSON follow emits one object per line)',
        args: ['<id>'],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_LOG_LIMIT_OPTIONS,
          since: { type: 'string', description: 'Duration or ISO timestamp' },
          cursor: { type: 'string', description: 'Opaque continuation cursor' },
          follow: {
            type: 'boolean',
            description: 'Poll new logs until interrupted or the build ends',
          },
        },
        run: runOperator,
      }),
    },
  }),
  build: defineCommand({
    description: 'Administer platform build',
    summary:
      'Administer platform build. Operator credentials are separate from deployment credentials.',
    prompt: { hint: OPERATOR_GROUP_HINT },
    subcommands: {
      show: defineCommand({
        description: 'Inspect a managed build',
        args: ['<id>'],
        options: OPERATOR_OPTIONS,
        run: runOperator,
      }),
      logs: defineCommand({
        description: 'Read build logs (JSON follow emits one object per line)',
        args: ['<id>'],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_LOG_LIMIT_OPTIONS,
          since: { type: 'string', description: 'Last received sequence number' },
          follow: {
            type: 'boolean',
            description: 'Poll new logs until interrupted or the build ends',
          },
        },
        run: runOperator,
      }),
    },
  }),
  bindings: defineCommand({
    description: 'Manage approved service and Secrets Store bindings for production projects',
    prompt: { hint: OPERATOR_GROUP_HINT },
    subcommands: {
      list: defineCommand({
        description: 'Show approved resources and grant IDs',
        options: OPERATOR_OPTIONS,
        run: runOperator,
      }),
      enable: defineCommand({
        description: 'Allow admins to grant approved resources',
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      disable: defineCommand({
        description: 'Disable bindings and revoke all grants',
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      grant: defineCommand({
        description: 'Bind an approved resource on the next production deploy',
        args: ['<resourceId>', '<projectId>', '<alias>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      revoke: defineCommand({
        description: 'Stop future calls through a grant on all deployments',
        args: ['<grantId>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
    },
  }),
  signup: defineCommand({
    description: 'Administer platform signup',
    summary:
      'Administer platform signup. Operator credentials are separate from deployment credentials.',
    prompt: { hint: OPERATOR_GROUP_HINT },
    subcommands: {
      show: defineCommand({
        description: 'Inspect signup restrictions and allowlist',
        options: OPERATOR_OPTIONS,
        run: runOperator,
      }),
      restrict: defineCommand({
        description: 'Restrict signup to the allowlist',
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      open: defineCommand({
        description: 'Open public signup',
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      allow: defineCommand({
        description: 'Add a GitHub, email, or exact login identity grant',
        args: ['<type>', '<pattern>', '[subject]'],
        usage: [
          'void platform signup allow <github|email> <pattern> [options]',
          'void platform signup allow identity <connection-id> <subject> [options]',
        ],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          note: { type: 'string', description: 'Allowlist note' },
        },
        run: runOperator,
      }),
      disallow: defineCommand({
        description: 'Remove a GitHub, email, or exact login identity grant',
        args: ['<type>', '<pattern>', '[subject]'],
        usage: [
          'void platform signup disallow <github|email> <pattern> [options]',
          'void platform signup disallow identity <connection-id> <subject> [options]',
        ],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      remove: defineCommand({
        description: 'Remove a GitHub or email allowlist pattern (compatibility alias)',
        args: ['<type>', '<pattern>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
    },
  }),
  invitation: defineCommand({
    description: 'Administer platform invitation',
    summary:
      'Administer platform invitation. Operator credentials are separate from deployment credentials.',
    prompt: { hint: OPERATOR_GROUP_HINT },
    subcommands: {
      list: defineCommand({
        description: 'List invitations',
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_PAGE_OPTIONS },
        run: runOperator,
      }),
      send: defineCommand({
        description: 'Send invitations to comma-separated email addresses',
        args: ['<emails>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      revoke: defineCommand({
        description: 'Revoke an invitation',
        args: ['<id>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
    },
  }),
  system: defineCommand({
    description: 'Administer platform system',
    summary:
      'Administer platform system. Operator credentials are separate from deployment credentials.',
    prompt: { hint: OPERATOR_GROUP_HINT },
    subcommands: {
      overview: defineCommand({
        description: 'Inspect platform usage and capacity',
        options: OPERATOR_OPTIONS,
        run: runOperator,
      }),
      health: defineCommand({
        description: 'Check platform health',
        options: OPERATOR_OPTIONS,
        run: runOperator,
      }),
      'cli-versions': defineCommand({
        description: 'Inspect CLI version adoption and deployment statistics',
        options: OPERATOR_OPTIONS,
        run: runOperator,
      }),
      'asset-migrations': defineCommand({
        description: 'Inventory legacy assets in active and retained deployments',
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_PAGE_OPTIONS },
        run: runOperator,
      }),
      events: defineCommand({
        description: 'List operator audit events',
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_PAGE_OPTIONS },
        run: runOperator,
      }),
      'backfill-queue-tokens': defineCommand({
        description: 'Repair queue entries: missing authentication tokens and plan limits',
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          cursor: { type: 'string', description: 'Opaque cursor returned by the previous run' },
        },
        run: runOperator,
      }),
      'materialize-durable-snapshots': defineCommand({
        description: 'Copy Durable Object releases back to the layout older platforms read',
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          cursor: { type: 'string', description: 'Opaque cursor returned by the previous run' },
        },
        run: runOperator,
      }),
      'sandbox-drain': defineCommand({
        description: 'Drain and verify managed Sandbox container applications',
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          cursor: { type: 'string', description: 'Opaque cursor returned by --plan' },
        },
        run: runOperator,
      }),
      'rotate-proxy-tokens': defineCommand({
        description: 'Rotate project proxy tokens on tenant Workers',
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          project: { type: 'string', description: 'Project ID' },
          all: { type: 'boolean', description: 'Rotate every project' },
        },
        run: runOperator,
      }),
    },
  }),
  'custom-domains': defineCommand({
    description: 'Administer platform custom-domains',
    summary:
      'Administer platform custom-domains. Operator credentials are separate from deployment credentials.',
    prompt: { hint: OPERATOR_GROUP_HINT },
    subcommands: {
      'verified-zones': defineCommand({
        description: 'Show the zones whose custom hostnames need a TXT record',
        options: OPERATOR_OPTIONS,
        run: runOperator,
      }),
      'verified-zones-set': defineCommand({
        description:
          'Set the zones whose custom hostnames need a TXT record (comma-separated, or none)',
        args: ['<zones>'],
        usage: ['void platform custom-domains verified-zones-set <zones|none> [options]'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      approve: defineCommand({
        description: 'Let a project add a hostname in a verified zone without its TXT record',
        args: ['<id>', '<hostname>'],
        usage: ['void platform custom-domains approve <project-id> <hostname> [options]'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
    },
  }),
  email: defineCommand({
    description: 'Administer platform email',
    summary:
      'Administer platform email. Operator credentials are separate from deployment credentials.',
    prompt: { hint: 'Domains, shared recipients, policy, limits, and recovery' },
    subcommands: {
      policy: defineCommand({
        description: 'Show the recipient policy for the shared sender',
        options: OPERATOR_OPTIONS,
        run: runOperator,
      }),
      'policy-set': defineCommand({
        description: 'Set the recipient policy: verified, domains, or any',
        args: ['<mode>'],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          domains: {
            type: 'string',
            description: 'Comma-separated recipient domains for mode=domains',
          },
        },
        run: runOperator,
      }),
      settings: defineCommand({
        description: 'Show platform email settings',
        options: OPERATOR_OPTIONS,
        run: runOperator,
      }),
      'settings-set': defineCommand({
        description: 'Set who manages email domains: self-serve or admin',
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          domains: { type: 'string', description: 'self-serve or admin' },
        },
        run: runOperator,
      }),
      limit: defineCommand({
        description: "Set a project's monthly and burst recipient submission caps",
        args: ['<project>'],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          monthly: { type: 'string', description: 'Recipient submissions per UTC calendar month' },
          burst: {
            type: 'string',
            description: 'Recipient submissions per rolling 60-second window',
          },
        },
        run: runOperator,
      }),
      logs: defineCommand({
        description: 'Inspect retained email receipt and recipient outcomes for a project',
        args: ['<project>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_PAGE_OPTIONS },
        run: runOperator,
      }),
      attempts: defineCommand({
        description: 'List unresolved email send attempts awaiting operator reconciliation',
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_PAGE_OPTIONS,
          project: { type: 'string', description: 'Project id or slug' },
        },
        run: runOperator,
      }),
      'attempt-resolve': defineCommand({
        description: 'Resolve a stopped send as outcome unknown and release its cleanup fence',
        args: ['<id>'],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          reason: {
            type: 'string',
            description: 'Audit reason without recipient or message content',
          },
          ended: {
            type: 'boolean',
            description: 'Attest that the original provider execution has ended',
          },
        },
        run: runOperator,
      }),
      'operation-resolve': defineCommand({
        description: 'Resolve an ended ambiguous email setup write with operator attestation',
        args: ['<id>'],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          outcome: { type: 'string', description: 'Provider outcome: applied or not-applied' },
          reason: { type: 'string', description: 'Audit reason for the verified provider outcome' },
          ended: {
            type: 'boolean',
            description: 'Attest that the original provider execution has ended',
          },
        },
        run: runOperator,
      }),
      'shared-recipients': defineCommand({
        description: 'Inspect shared inbound recipient rules and interrupted creation intents',
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_PAGE_OPTIONS,
          project: {
            type: 'string',
            description: 'Project id or slug, including a project awaiting deletion',
          },
        },
        run: runOperator,
      }),
      'shared-recipient-resolve': defineCommand({
        description:
          'Resolve an ended ambiguous shared recipient creation after provider inspection',
        args: ['<id>'],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          outcome: { type: 'string', description: 'Provider outcome: applied or not-applied' },
          reason: { type: 'string', description: 'Audit reason for the verified provider outcome' },
          ended: {
            type: 'boolean',
            description: 'Attest that the original provider execution has ended',
          },
        },
        run: runOperator,
      }),
      domains: defineCommand({
        description: 'List email domains registered on this platform',
        options: {
          ...OPERATOR_OPTIONS,
          project: { type: 'string', description: 'Project id or slug' },
        },
        run: runOperator,
      }),
      'domain-add': defineCommand({
        description: 'Register an email domain for a project with the platform credential',
        args: ['<domain>'],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          project: { type: 'string', description: 'Project id or slug' },
          'token-stdin': {
            type: 'boolean',
            description: 'Read a scoped Cloudflare API token from stdin',
          },
          'outbound-only': {
            type: 'boolean',
            description:
              'Send only; leave the MX records and inbound mail with the current provider',
          },
        },
        run: runOperator,
      }),
      'domain-status': defineCommand({
        description: "Inspect an email domain's setup, credential and relay",
        args: ['<domain>'],
        options: OPERATOR_OPTIONS,
        run: runOperator,
      }),
      'domain-sync': defineCommand({
        description: 'Reconcile an email domain with its Cloudflare setup',
        args: ['<domain>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      'domain-rotate-secret': defineCommand({
        description: "Rotate an email domain's ingress secret",
        args: ['<domain>'],
        options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
        run: runOperator,
      }),
      'domain-remove': defineCommand({
        description: 'Remove an email domain and its Cloudflare setup',
        args: ['<domain>'],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          'token-stdin': {
            type: 'boolean',
            description:
              'Read a replacement Cloudflare token for blocked project cleanup from stdin',
          },
        },
        run: runOperator,
      }),
    },
  }),
  worker: defineCommand({
    description: 'Administer platform worker',
    summary:
      'Administer platform worker. Operator credentials are separate from deployment credentials.',
    prompt: { hint: OPERATOR_GROUP_HINT },
    subcommands: {
      list: defineCommand({
        description: 'List hosted platform workers',
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_PAGE_OPTIONS,
          environment: {
            type: 'string',
            choices: ['production', 'staging'],
            description: 'production or staging',
          },
        },
        run: runOperator,
      }),
      show: defineCommand({
        description: 'Inspect hosted worker versions',
        args: ['<id>'],
        options: {
          ...OPERATOR_OPTIONS,
          environment: {
            type: 'string',
            choices: ['production', 'staging'],
            description: 'production or staging',
          },
        },
        run: runOperator,
      }),
      rollback: defineCommand({
        description: 'Roll back a hosted worker to a version',
        args: ['<id>', '<versionId>'],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          environment: {
            type: 'string',
            choices: ['production', 'staging'],
            description: 'production or staging',
          },
        },
        run: runOperator,
      }),
      'rollback-all': defineCommand({
        description: 'Roll back all hosted workers to their previous versions',
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_CHANGE_OPTIONS,
          environment: {
            type: 'string',
            choices: ['production', 'staging'],
            description: 'production or staging',
          },
        },
        run: runOperator,
      }),
      events: defineCommand({
        description: 'List hosted worker events or inspect a batch',
        args: ['[batchId]'],
        options: {
          ...OPERATOR_OPTIONS,
          ...OPERATOR_PAGE_OPTIONS,
          environment: {
            type: 'string',
            choices: ['production', 'staging'],
            description: 'production or staging',
          },
        },
        run: runOperator,
      }),
    },
  }),
};

/** The operator groups, spread into `void platform`'s subcommands. Any repeated option is refused. */
export const platformOperatorCommands: Record<PlatformOperatorGroup, CliCommand> =
  Object.fromEntries(
    Object.entries(operatorGroups).map(([name, group]) => [name, refuseRepeatedOptions(group)]),
  ) as Record<PlatformOperatorGroup, CliCommand>;

/**
 * `void platform domain add` and `remove`, beside `domain set`, which works on the installation.
 * Any repeated option is refused.
 */
export const projectDomainCommands: Record<'add' | 'remove', CliCommand> = {
  add: refuseRepeatedOptions(
    defineCommand({
      description: 'Assign a separate domain to a project',
      summary:
        'Serve a project and its subdomains on a separate domain. Shows the changes first. To continue an unfinished setup, check the changes with --plan, then run it again.',
      args: ['<domain>'],
      options: {
        project: {
          type: 'string',
          value: '<name>',
          description: 'The project to assign the domain to (required)',
        },
        ...OPERATOR_OPTIONS,
        ...OPERATOR_CHANGE_OPTIONS,
      },
      run: runOperator,
    }),
  ),
  remove: refuseRepeatedOptions(
    defineCommand({
      description: 'Remove the separate domain of a project',
      summary:
        'Stop serving a project on its separate domain, then delete the DNS records and Workers routes. The domain stays in the Cloudflare account.',
      args: ['<domain>'],
      options: { ...OPERATOR_OPTIONS, ...OPERATOR_CHANGE_OPTIONS },
      run: runOperator,
    }),
  ),
};
