import { defineCommand, refuseRepeatedOptions } from '../cli-command.ts';
import type { CliCommand, CliInput, CliOption } from '../cli-command.ts';
import { platformOperatorCommands, projectDomainCommands } from './platform-operator.ts';

async function runPlatform(input: CliInput): Promise<void> {
  const [{ toPlatformArgs }, { runPlatformCommand }] = await Promise.all([
    import('../platform-args.ts'),
    import('../platform-cmd.ts'),
  ]);
  await runPlatformCommand(input.root, toPlatformArgs(input));
}

/** `--plan` and `--yes` on the lifecycle commands that change an installation. */
const lifecyclePlan = {
  type: 'boolean',
  description: 'Print the exact plan without making changes',
} as const satisfies CliOption;
const lifecycleYes = {
  type: 'boolean',
  description: 'Acknowledge non-interactive Cloudflare changes',
} as const satisfies CliOption;

const runtime = {
  type: 'string',
  value: '<path>',
  description: 'Deploy an integrity-checked runtime directory instead of the package',
} as const satisfies CliOption;

/** Optional platform features, as `void platform install` turns them on. */
const installFeatureOptions = {
  'custom-domains': {
    type: 'boolean',
    description: 'Let projects use their own domains. Not available with --workers-dev',
  },
  'security-audits': {
    type: 'boolean',
    description:
      'Allow security audits. Needs Cloudflare Containers and Workers AI; it turns nothing on until an administrator sets a scan mode',
  },
  images: { type: 'boolean', description: 'Let projects bind Cloudflare Images, metered by plan' },
  artifacts: {
    type: 'boolean',
    description:
      'Give each project its own Cloudflare Artifacts namespace. Needs Account → Artifacts → Write on the runtime token',
  },
  'ai-search': {
    type: 'boolean',
    description:
      'Let up to 100 projects bind Cloudflare AI Search, unmetered. Needs Account → AI Search → Write on the runtime token',
  },
  'analytics-engine': {
    type: 'boolean',
    description: 'Let projects write to Analytics Engine datasets of their own, unmetered',
  },
  media: {
    type: 'boolean',
    description: 'Let projects bind Cloudflare Media Transformations, unmetered',
  },
  'web-search': {
    type: 'boolean',
    description: 'Let projects search the web through the platform AI Gateway, unmetered',
  },
  'dynamic-workers': {
    type: 'boolean',
    description: 'Let projects load code as Dynamic Workers, unmetered',
  },
  vectorize: {
    type: 'boolean',
    description:
      'Give projects Vectorize indexes of their own, unmetered. Needs Account → Vectorize → Write on the runtime token',
  },
  pipelines: {
    type: 'boolean',
    description:
      'Let up to 20 projects send events to files in their own storage with Basin Pipelines, unmetered. Needs Account → Pipelines → Write on the runtime token',
  },
} as const satisfies Record<string, CliOption>;

/** Optional platform features, as `upgrade` and `repair` turn them on for an installation. */
const installedFeatureOptions = {
  'custom-domains': {
    type: 'boolean',
    description: 'Turn on project custom domains; omission keeps the saved setting',
  },
  'security-audits': {
    type: 'boolean',
    description:
      'Allow security audits (needs Containers and Workers AI); omission keeps the saved setting',
  },
  images: {
    type: 'boolean',
    description: 'Let projects bind Cloudflare Images; omission keeps the saved setting',
  },
  artifacts: {
    type: 'boolean',
    description:
      'Give each project its own Cloudflare Artifacts namespace; omission keeps the saved setting',
  },
  'ai-search': {
    type: 'boolean',
    description:
      'Let up to 100 projects bind Cloudflare AI Search, unmetered; omission keeps the saved setting',
  },
  'analytics-engine': {
    type: 'boolean',
    description:
      'Let projects write to Analytics Engine datasets of their own; omission keeps the saved setting',
  },
  media: {
    type: 'boolean',
    description:
      'Let projects bind Cloudflare Media Transformations; omission keeps the saved setting',
  },
  'web-search': {
    type: 'boolean',
    description:
      'Let projects search the web through the platform AI Gateway; omission keeps the saved setting',
  },
  'dynamic-workers': {
    type: 'boolean',
    description: 'Let projects load code as Dynamic Workers; omission keeps the saved setting',
  },
  vectorize: {
    type: 'boolean',
    description: 'Give projects Vectorize indexes of their own; omission keeps the saved setting',
  },
  pipelines: {
    type: 'boolean',
    description:
      'Let up to 20 projects send events to files in their own storage with Basin Pipelines; omission keeps the saved setting',
  },
} as const satisfies Record<string, CliOption>;

/** What `upgrade` and `repair` share: a runtime, the dashboard origin and the features. */
const reconcileOptions = {
  plan: lifecyclePlan,
  runtime,
  'dashboard-url': {
    type: 'string',
    value: '<origin>',
    description: 'Configure a separately deployed dashboard; omission keeps its saved origin',
  },
  ...installedFeatureOptions,
} as const satisfies Record<string, CliOption>;

const upgradeOptions = {
  ...reconcileOptions,
  'control-plane-domain': {
    type: 'string',
    value: '<hostname>',
    description:
      'Use the first Custom Domain attached to the API Worker as its login and API origin',
  },
  'runtime-logs': {
    type: 'string',
    choices: ['full', 'minimal'],
    description:
      'minimal keeps request URLs, console and exception messages out of runtime logs; omission keeps the saved setting',
  },
  bindings: {
    type: 'string',
    value: '<file>',
    description:
      'Replace the approved project binding catalog from a JSON file. Use [] to remove all resources.',
  },
  outbound: {
    type: 'string',
    choices: ['on', 'off'],
    description:
      'Send project fetch() subrequests through the outbound network policy and turn off Sandbox internet access; omission keeps the saved setting',
  },
  'outbound-deny': {
    type: 'string',
    value: '<list>',
    allowEmpty: true,
    description:
      'Comma-separated hostnames, IP addresses and CIDR ranges the policy refuses; turns the policy on, "" clears the list',
  },
  'storage-location': {
    type: 'string',
    value: '<hint|automatic>',
    description:
      'Default R2 location hint for new project buckets; automatic clears it, omission keeps it',
  },
  yes: lifecycleYes,
} as const satisfies Record<string, CliOption>;

const repairOptions = {
  ...reconcileOptions,
  'auth-config': {
    type: 'string',
    value: '<path>',
    description:
      'While first administrator setup is pending, replace its login settings (install file format)',
  },
  yes: lifecycleYes,
} as const satisfies Record<string, CliOption>;

const installOptions = {
  'auth-config': {
    type: 'string',
    value: '<path>',
    description:
      'Read login methods and signup policy from nonsecret JSON with environment secret references',
  },
  'login-methods': {
    type: 'string',
    value: '<methods>',
    description: 'Comma-separated github, google, oidc, or cloudflare-access login methods',
  },
  'access-protection': {
    type: 'boolean',
    description: 'Protect platform UI and APIs with Cloudflare Access',
  },
  'no-access-protection': { type: 'boolean', description: 'Skip Cloudflare Access protection' },
  'app-access': {
    type: 'string',
    choices: ['public', 'platform', 'custom'],
    description: 'Choose public apps, reuse platform Access, or select separate app policies',
  },
  hyperdrive: {
    type: 'string',
    value: '<create|id>',
    description: 'Create Hyperdrive or use the specified existing configuration',
  },
  name: { type: 'string', value: '<slug>', description: 'Installation name' },
  'workers-dev': {
    type: 'boolean',
    description: 'Use workers.dev for testing. Add a domain later.',
  },
  'display-name': { type: 'string', value: '<name>', description: 'Human-readable platform name' },
  account: { type: 'string', value: '<id>', description: 'Cloudflare account id' },
  'application-domain': {
    type: 'string',
    value: '<domain>',
    description: 'Base domain for applications',
  },
  zone: {
    type: 'string',
    value: '<domain>',
    description: 'Cloudflare zone containing the app domain',
  },
  'dedicated-zone': {
    type: 'boolean',
    description: 'Allow zone-wide application catch-all routes',
  },
  'no-dedicated-zone': {
    type: 'boolean',
    description: 'Skip zone-wide application catch-all routes',
  },
  ...installFeatureOptions,
  'control-plane-domain': {
    type: 'string',
    value: '<domain>',
    description: 'Optional API hostname',
  },
  'no-control-plane-domain': {
    type: 'boolean',
    description: 'Use the default workers.dev API hostname',
  },
  'dashboard-url': {
    type: 'string',
    value: '<origin>',
    description: 'HTTPS origin of a separately deployed dashboard',
  },
  plan: { type: 'boolean', description: 'Print the exact plan without changing Cloudflare' },
  resume: { type: 'boolean', description: 'Resume the matching local installation' },
  runtime,
  'runtime-logs': {
    type: 'string',
    choices: ['full', 'minimal'],
    description: 'minimal keeps request URLs, console and exception messages out of runtime logs',
  },
  yes: { type: 'boolean', description: 'Acknowledge changes without an interactive prompt' },
  'storage-location': {
    type: 'string',
    value: '<hint|automatic>',
    description:
      'Default R2 location hint for new project buckets (apac, eeur, enam, weur, wnam, oc)',
  },
} as const satisfies Record<string, CliOption>;

/** Options every `config auth` and `config plans` command takes. */
const connection = {
  type: 'string',
  value: '<slug-or-url>',
  description: 'Select a registered platform',
} as const satisfies CliOption;
const json = {
  type: 'boolean',
  description: 'Print structured output',
} as const satisfies CliOption;
const configYes = { type: 'boolean', description: 'Apply without prompting' } as const;

/** A `config auth` change: preview it or apply it without prompting. */
const authChangeOptions = {
  plan: { type: 'boolean', description: 'Validate and preview a change' },
  yes: configYes,
  json,
} as const satisfies Record<string, CliOption>;
const authInstallation = {
  type: 'string',
  value: '<id>',
  description: 'Select recovery authority for protection or provider recovery',
} as const satisfies CliOption;
const authFile = {
  type: 'string',
  value: '<path>',
  description: 'Read nonsecret configuration from JSON',
} as const satisfies CliOption;
const clientSecretEnv = {
  type: 'string',
  value: '<name>',
  description: 'Read the client secret from an environment variable',
} as const satisfies CliOption;
const testId = {
  type: 'string',
  value: '<id>',
  description: 'Use a completed test',
} as const satisfies CliOption;

/** A `config plans` change: preview it or apply it without prompting. */
const plansChangeOptions = {
  plan: { type: 'boolean', description: 'Preview the change and affected accounts' },
  yes: configYes,
  json,
} as const satisfies Record<string, CliOption>;
const planFile = {
  type: 'string',
  value: '<path>',
  description: 'Read plan settings, partial limits, aiLogging, and securityCap from JSON',
} as const satisfies CliOption;
const planName = {
  type: 'string',
  value: '<name>',
  description: 'Set the display name when adding or editing',
} as const satisfies CliOption;
const securityCap = {
  type: 'string',
  value: '<usd|none|inherit>',
  description: 'Monthly security scan cap for each project on the plan (inherit = policy default)',
} as const satisfies CliOption;

const authCommand = defineCommand({
  description: 'Configure login methods, company protection, and provider recovery',
  summary:
    'Manage login methods and independent platform protection. Without a command, opens interactive configuration.',
  options: { connection, json },
  run: runPlatform,
  subcommands: {
    list: defineCommand({
      description: 'List configured login methods and platform protection',
      options: { connection, json },
      run: runPlatform,
    }),
    show: defineCommand({
      description: 'Inspect a login method without displaying secrets',
      args: ['<id>'],
      options: { connection, json },
      run: runPlatform,
    }),
    initialize: defineCommand({
      description: 'Import existing login settings before first configuration',
      options: { connection, ...authChangeOptions },
      run: runPlatform,
    }),
    add: defineCommand({
      description: 'Configure a new login method',
      summary: 'Configure a new login method: github, google, oidc, or cloudflare-access.',
      args: ['<kind>'],
      options: {
        connection,
        id: { type: 'string', value: '<id>', description: 'Name a new OIDC or Access connection' },
        file: authFile,
        'client-secret-env': clientSecretEnv,
        ...authChangeOptions,
      },
      run: runPlatform,
    }),
    configure: defineCommand({
      description: 'Stage an update to a login method',
      args: ['<id>'],
      options: {
        connection,
        file: authFile,
        'client-secret-env': clientSecretEnv,
        ...authChangeOptions,
      },
      run: runPlatform,
    }),
    test: defineCommand({
      description: 'Verify a login configuration in the browser',
      args: ['<id>'],
      options: { connection, ...authChangeOptions },
      run: runPlatform,
    }),
    enable: defineCommand({
      description: 'Enable a successfully tested configuration',
      args: ['<id>'],
      options: { connection, 'test-id': testId, ...authChangeOptions },
      run: runPlatform,
    }),
    disable: defineCommand({
      description: 'Disable a method and revoke its human sessions',
      args: ['<id>'],
      options: { connection, ...authChangeOptions },
      run: runPlatform,
    }),
    link: defineCommand({
      description: 'Explicitly link a tested identity to your account',
      args: ['<id>'],
      options: { connection, 'test-id': testId, ...authChangeOptions },
      run: runPlatform,
    }),
    admission: defineCommand({
      description: 'Choose invited, company-approved, or public signup',
      options: { connection, file: authFile, ...authChangeOptions },
      run: runPlatform,
    }),
    session: defineCommand({
      description: 'Set how long new login sessions last, such as 7d or 12h',
      usage: ['void platform config auth session --lifetime <duration> [options]'],
      options: {
        connection,
        lifetime: {
          type: 'string',
          value: '<duration>',
          description: 'Minutes, hours or days, such as 30m, 12h or 7d',
        },
        ...authChangeOptions,
      },
      run: runPlatform,
    }),
    protection: defineCommand({
      description: 'Create or connect Access protection independently from login',
      subcommands: {
        enable: defineCommand({
          description: 'Create or connect Access protection and revoke human sessions',
          options: {
            connection,
            installation: authInstallation,
            file: {
              type: 'string',
              value: '<path>',
              description: 'Read the Access application configuration from JSON',
            },
            ...authChangeOptions,
          },
          run: runPlatform,
        }),
        disable: defineCommand({
          description: 'Remove Access protection, keep its applications, and revoke human sessions',
          options: { connection, installation: authInstallation, ...authChangeOptions },
          run: runPlatform,
        }),
        show: defineCommand({
          description: 'Print the live protection settings as JSON',
          // Accepted and ignored, as before the command table, so scripts that pass the
          // enable options to every protection command keep working.
          options: {
            connection,
            json,
            installation: { ...authInstallation, hidden: true },
            file: { ...authFile, hidden: true },
            plan: { ...authChangeOptions.plan, hidden: true },
            yes: { ...configYes, hidden: true },
          },
          run: runPlatform,
        }),
      },
    }),
    recover: defineCommand({
      description: 'Recover an existing administrator using installation authority',
      args: ['<id>'],
      options: {
        connection,
        installation: authInstallation,
        file: authFile,
        'client-secret-env': clientSecretEnv,
        ...authChangeOptions,
      },
      run: runPlatform,
    }),
  },
});

const plansCommand = defineCommand({
  description: 'Manage plans, account limits, and the default plan',
  summary: 'Manage plans and limits. Without a command, opens interactive configuration.',
  options: { connection, json },
  run: runPlatform,
  subcommands: {
    show: defineCommand({
      description: 'Show the catalog or one plan and its account count',
      args: ['[id]'],
      options: { connection, json },
      run: runPlatform,
    }),
    add: defineCommand({
      description: 'Copy an existing plan with a new stable ID',
      args: ['<id>'],
      options: {
        connection,
        copy: {
          type: 'string',
          value: '<id>',
          description: 'Copy this plan when adding a new one',
        },
        name: planName,
        file: planFile,
        'security-cap': securityCap,
        ...plansChangeOptions,
      },
      examples: [
        [
          'void platform config plans add team --copy pro --name Team',
          'Add a plan copied from pro',
        ],
      ],
      run: runPlatform,
    }),
    set: defineCommand({
      description:
        'Edit a plan name, limits, build size, AI Gateway logging default, or security scan cap',
      args: ['<id>'],
      options: {
        connection,
        name: planName,
        file: planFile,
        'security-cap': securityCap,
        ...plansChangeOptions,
      },
      run: runPlatform,
    }),
    reset: defineCommand({
      description: 'Restore a built-in plan’s original limits and build size',
      args: ['<id>'],
      options: { connection, ...plansChangeOptions },
      run: runPlatform,
    }),
    archive: defineCommand({
      description: 'Keep current accounts while stopping new assignments',
      args: ['<id>'],
      options: { connection, ...plansChangeOptions },
      run: runPlatform,
    }),
    restore: defineCommand({
      description: 'Allow assignments to an archived plan again',
      args: ['<id>'],
      options: { connection, ...plansChangeOptions },
      run: runPlatform,
    }),
    remove: defineCommand({
      description: 'Remove an unused plan or move its accounts to a replacement',
      args: ['<id>'],
      options: {
        connection,
        replacement: {
          type: 'string',
          value: '<id>',
          description: 'Move accounts and any default before removing a plan',
        },
        ...plansChangeOptions,
      },
      run: runPlatform,
    }),
    default: defineCommand({
      description: 'Choose the plan new accounts receive',
      args: ['<id>'],
      options: { connection, ...plansChangeOptions },
      run: runPlatform,
    }),
    sync: defineCommand({
      description: 'Continue pending account limit and AI logging updates',
      options: { connection, ...plansChangeOptions },
      run: runPlatform,
    }),
  },
});

export const platformCommand: CliCommand = defineCommand({
  description: 'Install Void platforms and administer users, projects, access, and operations',
  summary:
    'Install Void platforms and administer users, projects, access, and operations. Use `void connect` to join one.',
  prompt: {
    intro:
      'A Void platform lets a team deploy Void apps to a shared Cloudflare account.\n' +
      'This command sets up and manages platforms. Join with `void connect <url>`.\n' +
      'Docs: https://void.cloud/guide/self-hosted-platform',
  },
  subcommands: {
    ...platformOperatorCommands,
    config: defineCommand({
      description: 'Configure login methods, protection, plans, or limits',
      prompt: { hint: 'Authentication, plans, and limits' },
      // Both refuse any repeated option.
      subcommands: {
        auth: refuseRepeatedOptions(authCommand),
        plans: refuseRepeatedOptions(plansCommand),
      },
    }),
    list: defineCommand({
      description: 'List installed and connected platforms',
      run: runPlatform,
    }),
    use: defineCommand({
      description: 'Select the default Void platform',
      summary: 'Select the default Void platform by installation slug, name, saved ID, or API URL.',
      args: ['[id]'],
      run: runPlatform,
    }),
    status: defineCommand({
      description: 'Inspect a platform, its health and its optional features',
      args: ['[id]'],
      options: {
        check: {
          type: 'boolean',
          description:
            'Also check the saved installation in Cloudflare, such as signup grants that still name GitHub usernames',
        },
        json: { type: 'boolean', description: 'Print structured output' },
      },
      run: runPlatform,
    }),
    discover: defineCommand({
      description: 'Recover installations from a Cloudflare account',
      summary: 'Recover owned platform installations from Cloudflare.',
      options: {
        account: { type: 'string', value: '<id>', description: 'Cloudflare account id' },
        installation: {
          type: 'string',
          value: '<id-or-name>',
          description: 'Recover only one installation from a shared account',
        },
      },
      run: runPlatform,
    }),
    domain: defineCommand({
      description: 'Add an application domain, or assign a separate domain to a project',
      summary:
        'Add an application domain while keeping existing workers.dev URLs, or assign a separate domain to a project. Without a command, asks for the application domain.',
      prompt: { hint: 'Set an application domain' },
      run: runPlatform,
      subcommands: {
        set: defineCommand({
          description: 'Add an application domain to a test platform',
          summary:
            'Set up DNS and verify HTTPS before making an application domain canonical. Rerun to resume.',
          args: ['<domain>'],
          options: {
            installation: {
              type: 'string',
              value: '<id>',
              description: 'Choose an installed platform; otherwise select interactively',
            },
            zone: {
              type: 'string',
              value: '<domain>',
              description: 'Containing Cloudflare zone; detected when it already exists',
            },
            'dedicated-zone': {
              type: 'boolean',
              description: 'Add catch-all routes for a zone dedicated to this platform',
            },
            plan: { type: 'boolean', description: 'Preview without making changes' },
            yes: { type: 'boolean', description: 'Apply without an interactive confirmation' },
          },
          run: runPlatform,
        }),
        ...projectDomainCommands,
      },
    }),
    install: defineCommand({
      description: 'Install a Void platform in Cloudflare',
      summary: 'Install or resume a Void platform with a domain, or workers.dev for testing.',
      prompt: {
        hint: 'Preview and save choices with --plan, then select the saved plan to install',
      },
      options: installOptions,
      run: runPlatform,
    }),
    upgrade: defineCommand({
      description: 'Upgrade an installed Void platform',
      summary: 'Upgrade an installed platform without deleting resources.',
      args: ['[id]'],
      options: upgradeOptions,
      run: runPlatform,
    }),
    rollback: defineCommand({
      description: 'Restore a compatible earlier platform runtime',
      // The link is on a line of its own so that it isn't wrapped at 80 columns.
      summary:
        'Restore a compatible earlier runtime without reversing database migrations. If apps on the platform use Sandboxes, first read\n' +
        'https://void.cloud/guide/platform/installation/maintenance#sandboxes',
      usage: ['void platform rollback [id] --runtime <earlier-path> [options]'],
      args: ['[id]'],
      options: {
        runtime: {
          type: 'string',
          value: '<path>',
          description: 'Earlier compatible runtime to restore',
        },
        'from-runtime': {
          type: 'string',
          value: '<path>',
          description: 'Current installed runtime when it differs from the packaged runtime',
        },
        plan: lifecyclePlan,
        yes: lifecycleYes,
      },
      run: runPlatform,
    }),
    repair: defineCommand({
      description: 'Reconcile an installed Void platform or its unfinished login setup',
      summary:
        'Reconcile drift using the installation ownership manifest, or change the login settings while first administrator setup is pending.',
      args: ['[id]'],
      options: repairOptions,
      run: runPlatform,
    }),
    disable: defineCommand({
      description: 'Disable traffic without deleting data',
      summary: 'Disable platform traffic without deleting data.',
      args: ['[id]'],
      options: { plan: lifecyclePlan, yes: lifecycleYes },
      run: runPlatform,
    }),
    enable: defineCommand({
      description: 'Restore traffic for a disabled platform',
      summary: 'Restore configured traffic for a disabled platform.',
      args: ['[id]'],
      options: { plan: lifecyclePlan, runtime, yes: lifecycleYes },
      run: runPlatform,
    }),
    uninstall: defineCommand({
      description: 'Safely remove an installed Void platform',
      summary: 'Safely remove installer-owned platform resources.',
      args: ['[id]'],
      options: {
        plan: { type: 'boolean', description: 'Print the exact deletion and retention plan' },
        yes: { type: 'boolean', description: 'Acknowledge changes without an interactive prompt' },
        'purge-data': {
          type: 'boolean',
          description: 'Delete installer-owned data even when it contains apps',
        },
        'purge-resources': {
          type: 'boolean',
          description:
            'Delete every resource the installation created (includes --purge-data); keeps zones, adopted resources, and PostgreSQL',
        },
        'keep-zone': {
          type: 'boolean',
          hidden: true,
          description: 'Deprecated. Has no effect: uninstall always keeps zones',
        },
      },
      run: runPlatform,
    }),
  },
});
