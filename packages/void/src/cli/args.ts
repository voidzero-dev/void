import type { CliInput } from './cli-command.ts';
import { parseCliArgs } from './cli-run.ts';
import { voidCommand } from './commands.ts';
import type { RunDeployOptions } from './deploy-types.ts';

type DeployOptions = Omit<RunDeployOptions, 'reuseExistingWorker' | 'writeResult'>;

export function toDeployOptions(input: CliInput): DeployOptions {
  const values = input.values as {
    project?: string;
    dir?: string;
    spa?: boolean;
    'skip-build'?: boolean;
    'skip-migrations'?: boolean;
    debug?: boolean;
    platform?: 'cloudflare' | 'void';
    provision?: boolean;
    'require-email'?: boolean;
    atomic?: boolean;
    'readiness-attempts'?: string;
    preview?: string;
    json?: boolean;
  };
  const platform = values.platform;
  const provision = values.provision === true ? true : undefined;
  if (provision && platform !== 'cloudflare') {
    throw new Error('deploy: --provision requires --platform cloudflare.');
  }

  // Native Cloudflare email: fail the deploy — before any upload — instead of
  // continuing without email when the domain is not set up and nobody can press Enter
  // (CI / non-TTY). Only the Cloudflare backend runs the email step.
  const requireEmail = values['require-email'] === true ? true : undefined;
  const atomic = values.atomic === true ? true : undefined;
  if (requireEmail && platform !== 'cloudflare') {
    throw new Error('deploy: --require-email requires --platform cloudflare.');
  }

  // The Cloudflare backend deploys to the user's OWN account and therefore never
  // resolves a Void project. Static flags are target-neutral: both backends honor
  // `--dir` and `--spa` through their respective static deployment adapters.
  if (platform === 'cloudflare' && values.project !== undefined) {
    throw new Error(
      'deploy: --project is not supported with --platform cloudflare — this platform deploys ' +
        'to your own Cloudflare account and no Void project is involved.',
    );
  }

  let readinessAttempts: number | undefined;
  const readinessAttemptsRaw = values['readiness-attempts'];
  if (readinessAttemptsRaw !== undefined) {
    readinessAttempts = Number(readinessAttemptsRaw);
    if (!/^[1-9]\d*$/.test(readinessAttemptsRaw) || !Number.isSafeInteger(readinessAttempts)) {
      throw new Error('deploy: --readiness-attempts must be a positive integer.');
    }
    if (platform !== 'cloudflare') {
      throw new Error('deploy: --readiness-attempts requires --platform cloudflare.');
    }
  }
  const preview = values.preview;
  const json = values.json === true ? true : undefined;
  if (preview !== undefined) {
    if (platform !== 'cloudflare') {
      throw new Error('deploy: --preview requires --platform cloudflare.');
    }
    // The name and the Worker it targets are checked before connecting to Cloudflare.
    for (const [flag, set] of [
      ['--atomic', atomic],
      ['--provision', provision],
      ['--require-email', requireEmail],
    ] as const) {
      if (set) {
        throw new Error(`deploy: ${flag} cannot be combined with --preview.`);
      }
    }
  }
  if (json && preview === undefined) {
    throw new Error('deploy: --json is available only with --preview.');
  }

  return {
    preview,
    json,
    projectSlug: values.project,
    dir: values.dir,
    spa: values.spa === true ? true : undefined,
    skipBuild: values['skip-build'] === true ? true : undefined,
    skipMigrations: values['skip-migrations'] === true ? true : undefined,
    debug: values.debug === true ? true : undefined,
    platform,
    provision,
    requireEmail,
    atomic,
    ...(readinessAttempts !== undefined ? { readinessAttempts } : {}),
  };
}

export function parseDeployArgs(args: Array<string>): DeployOptions {
  return toDeployOptions(parseCliArgs(voidCommand, ['deploy', ...args]));
}
