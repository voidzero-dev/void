import { defineCommand } from '../cli-command.ts';
import type { CliCommand, CliInput, CliOption } from '../cli-command.ts';

/** Options of the commands that act on a Void platform project. */
const voidProjectOptions = {
  project: { type: 'string', value: '<name>', once: true, description: 'Project name override' },
  // `--platform void` names the default. `--platform cloudflare` is accepted only to explain
  // that the command is for the Void platform; see `toEmailArgs`.
  platform: {
    type: 'string',
    choices: ['cloudflare', 'void'],
    once: true,
    hidden: true,
    description: 'Deployment destination',
  },
} as const satisfies Record<string, CliOption>;

async function runEmail(input: CliInput): Promise<void> {
  const [{ toEmailArgs }, { runEmailCommand }] = await Promise.all([
    import('../email-args.ts'),
    import('../email.ts'),
  ]);
  await runEmailCommand(input.root, toEmailArgs(input));
}

export const emailCommand: CliCommand = defineCommand({
  description: 'Inspect email activity and manage verified recipients',
  summary:
    'Inspect email activity, manage verified recipients, and send and receive at your own domain.',
  subcommands: {
    usage: defineCommand({
      description: 'Show monthly outbound/inbound counts and quota',
      options: voidProjectOptions,
      run: runEmail,
    }),
    logs: defineCommand({
      description: 'Show recent email delivery activity',
      options: {
        ...voidProjectOptions,
        limit: {
          type: 'string',
          value: '<n>',
          description: 'How many entries to show (positive integer)',
        },
      },
      run: runEmail,
    }),
    destinations: defineCommand({
      description: 'List verified recipient addresses',
      options: voidProjectOptions,
      run: runEmail,
    }),
    allow: defineCommand({
      description: 'Add a recipient and trigger a Cloudflare verification email',
      args: ['<address>'],
      options: voidProjectOptions,
      run: runEmail,
    }),
    disallow: defineCommand({
      description: 'Remove a recipient from the verified allowlist',
      args: ['<address>'],
      options: voidProjectOptions,
      run: runEmail,
    }),
    alias: defineCommand({
      description: 'Show the shared mail address, or set a shorter permanent name for it',
      summary:
        'Show the project address on the shared mail domain, or give it a shorter name. The alias is permanent; the slug address keeps working.',
      args: ['[name]'],
      options: {
        ...voidProjectOptions,
        yes: {
          type: 'boolean',
          description: 'Set the alias without asking (it cannot be changed)',
        },
      },
      run: runEmail,
    }),
    // Void platform only; custom inbound requires a zone apex.
    domain: defineCommand({
      description: 'Send and receive at your own domain on a Cloudflare zone',
      subcommands: {
        add: defineCommand({
          description: 'Register the domain with a scoped Cloudflare API token',
          summary: 'Register a Cloudflare zone apex you own for sending and receiving.',
          args: ['<domain>'],
          options: voidProjectOptions,
          run: runEmail,
        }),
        status: defineCommand({
          description: 'Show inbound, outbound, management, and operation readiness',
          args: ['<domain>'],
          options: voidProjectOptions,
          run: runEmail,
        }),
        list: defineCommand({
          description: 'List registered email domains',
          options: voidProjectOptions,
          run: runEmail,
        }),
        sync: defineCommand({
          description: 'Reconcile the zone connection and refresh readiness',
          args: ['<domain>'],
          options: voidProjectOptions,
          run: runEmail,
        }),
        'rotate-secret': defineCommand({
          description: 'Rotate the shared zone ingress secret with a deployment probe',
          summary: 'Rotate the shared zone ingress secret and verify the deployed generation.',
          args: ['<domain>'],
          options: voidProjectOptions,
          run: runEmail,
        }),
        remove: defineCommand({
          description: 'Disable the domain assignment and reconcile shared resources',
          args: ['<domain>'],
          options: voidProjectOptions,
          run: runEmail,
        }),
      },
    }),
    // Native Cloudflare email reads the local project and your Cloudflare session, never a
    // Void project, so neither command takes `--project`. Without `--platform cloudflare`
    // the command explains where to run it, so the usage line shows it as required.
    status: defineCommand({
      description: 'Show the email setup state and address map on your own Cloudflare account',
      summary: 'Show the email setup state and address map. Exit 1 when not ready.',
      usage: ['void email status --platform cloudflare'],
      options: {
        platform: {
          type: 'string',
          choices: ['cloudflare', 'void'],
          once: true,
          prompt: true,
          description:
            'Your own Cloudflare account (required; on the Void platform use `void email usage`)',
        },
      },
      run: runEmail,
    }),
    setup: defineCommand({
      description: 'Set email up on your own Cloudflare account (one confirmation)',
      summary:
        'Set up Email Sending on your own Cloudflare account, plus Email Routing when the app has email/ handlers. Save the binding, sender, and handler addresses in the Cloudflare config managed by Void. Asks once before changing the account.',
      usage: ['void email setup --platform cloudflare'],
      options: {
        platform: {
          type: 'string',
          choices: ['cloudflare', 'void'],
          once: true,
          prompt: true,
          description: 'Your own Cloudflare account (required; the Void platform needs no setup)',
        },
      },
      run: runEmail,
    }),
  },
});
