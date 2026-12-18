import { defineCommand } from '../cli-command.ts';
import type { CliCommand } from '../cli-command.ts';

export const deployCommand: CliCommand = defineCommand({
  description: 'Build and deploy, or link an existing Cloudflare Worker',
  summary:
    'Build and deploy. Offers to link an existing Cloudflare Worker when no destination is configured.',
  options: {
    project: {
      type: 'string',
      value: '<name>',
      once: true,
      description: 'Deploy target project name',
    },
    dir: {
      type: 'string',
      value: '<path>',
      description: 'Deploy a static directory and skip build',
    },
    spa: { type: 'boolean', description: 'Use SPA mode for static deploys' },
    'skip-build': {
      type: 'boolean',
      description: 'Skip the build step and use existing output (static deploys on Cloudflare)',
    },
    'skip-migrations': {
      type: 'boolean',
      description: 'Deploy without applying application or authentication database migrations',
    },
    platform: {
      type: 'string',
      choices: ['cloudflare', 'void'],
      once: true,
      description: 'Override the platform saved by void init',
    },
    'require-email': {
      type: 'boolean',
      description:
        'Fail instead of deploying without email when the mail domain is not set up (with --platform cloudflare)',
    },
    provision: {
      type: 'boolean',
      description:
        'Run resource provisioning again even when every resource exists (with --platform cloudflare)',
    },
    atomic: {
      type: 'boolean',
      description:
        'Publish a Worker with Durable Objects or Workflows before checking readiness (Cloudflare only)',
    },
    'readiness-attempts': {
      type: 'string',
      value: '<count>',
      once: true,
      description:
        'Maximum /__void/ready probe attempts before failing or rolling back (Cloudflare only)',
    },
    preview: {
      type: 'string',
      value: '<name>',
      once: true,
      description:
        'Deploy a static site or SPA to a Cloudflare Preview with its own URL; production is unchanged (needs --platform cloudflare)',
    },
    json: {
      type: 'boolean',
      description:
        'With --preview, print one JSON object on stdout; everything else goes to stderr',
    },
    debug: {
      type: 'boolean',
      description:
        "Show the build's output and mirror the deploy log to stderr (both saved in ~/.void/logs)",
    },
  },
  examples: [
    ['void deploy', 'Deploy the linked project'],
    ['void deploy --project my-app', 'Deploy to a specific project'],
    ['void deploy --dir dist --spa', 'Deploy a static SPA directory'],
    ['void deploy --platform cloudflare', 'Deploy to your own Cloudflare account'],
    [
      'void deploy --platform cloudflare --preview pr-64',
      'Deploy a pull request preview; production is unchanged',
    ],
  ],
  run: async (input) => {
    const { toDeployOptions } = await import('../args.ts');
    const options = toDeployOptions(input);
    if (options.json) {
      const { runJsonCommandProcess } = await import('../json-command-process.ts');
      await runJsonCommandProcess(input.root, input.argv);
      return;
    }
    const { runDeploy } = await import('../deploy.ts');
    try {
      await runDeploy(input.root, options);
    } catch (error) {
      const [{ styleDeployFailure }, { logCloudflareUserError }] = await Promise.all([
        import('../deploy-errors.ts'),
        import('../cloudflare-user-output.ts'),
      ]);
      logCloudflareUserError(
        error instanceof Error ? error.message : String(error),
        styleDeployFailure,
      );
      process.exit(1);
    }
  },
});
