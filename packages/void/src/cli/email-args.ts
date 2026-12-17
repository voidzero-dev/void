import type { CliInput } from './cli-command.ts';
import { parseCliArgs } from './cli-run.ts';
import { voidCommand } from './commands.ts';
import type { SubcommandDef } from './subcommand-prompt.ts';

type EmailSubcommand =
  | 'usage'
  | 'logs'
  | 'destinations'
  | 'allow'
  | 'disallow'
  | 'alias'
  | 'domain'
  | 'status'
  | 'setup';

type EmailDomainVerb = 'add' | 'status' | 'list' | 'sync' | 'rotate-secret' | 'remove';

export interface EmailArgs {
  subcommand: EmailSubcommand;
  /** The nested `void email domain <verb>` verb — set only when subcommand is 'domain'. */
  domainVerb?: EmailDomainVerb;
  /** The domain positional of a domain verb (absent for `domain list`). */
  domain?: string;
  projectSlug?: string;
  limit?: number;
  address?: string;
  /** `cloudflare` is the developer's own account; `void` (the default) is the Void platform. */
  platform?: 'cloudflare' | 'void';
  /** `void email alias <name> --yes` sets the permanent alias without a prompt. */
  yes?: boolean;
}

export function toEmailArgs(input: CliInput): EmailArgs {
  const subcommand = input.path[1] as EmailSubcommand;
  const projectSlug = input.values.project as string | undefined;
  const platform = input.values.platform as EmailArgs['platform'];
  // A blank value (an empty shell variable) would skip `VOID_PROJECT` and use the linked project.
  if (projectSlug !== undefined && projectSlug.trim() === '') {
    throw new Error('email: --project requires a value.');
  }
  // `--platform cloudflare` reads the local project and the developer's own Cloudflare
  // session; only `status` and `setup` support it.
  if (platform === 'cloudflare' && subcommand !== 'status' && subcommand !== 'setup') {
    throw new Error(
      `email: --platform cloudflare applies to \`void email status\` and \`void email setup\` only (\`${subcommand}\` is a Void platform command).`,
    );
  }

  if (subcommand === 'domain') {
    return {
      subcommand,
      domainVerb: input.path[2] as EmailDomainVerb,
      domain: input.args.domain as string | undefined,
      projectSlug,
      platform,
    };
  }

  let limit: number | undefined;
  const rawLimit = input.values.limit as string | undefined;
  if (rawLimit !== undefined) {
    limit = Number.parseInt(rawLimit, 10);
    if (!Number.isFinite(limit) || limit <= 0) {
      throw new Error(`email: --limit must be a positive integer (got '${rawLimit}').`);
    }
  }
  const address = (input.args.address ?? input.args.name) as string | undefined;
  return {
    subcommand,
    projectSlug,
    limit,
    address,
    platform,
    ...(input.values.yes === true ? { yes: true } : {}),
  };
}

export function parseEmailArgs(args: Array<string>): EmailArgs {
  return toEmailArgs(parseCliArgs(voidCommand, ['email', ...args]));
}

/** Temporary: cli-legacy.ts still imports this, though it no longer routes `void email`. */
export const emailSubcommands: Array<SubcommandDef> = [];
