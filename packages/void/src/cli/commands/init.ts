import { defineCommand } from '../cli-command.ts';
import type { CliCommand } from '../cli-command.ts';

export const initCommand: CliCommand = defineCommand({
  description: 'Set up Void in a new or existing project',
  options: {
    tsconfig: { type: 'boolean', description: 'Update tsconfig.json and set up coding agents' },
    'no-install': { type: 'boolean', description: 'Skip installing dependencies after setup' },
    git: { type: 'boolean', description: 'Initialize a Git repository without prompting' },
    'no-git': { type: 'boolean', description: 'Skip Git repository initialization' },
    framework: {
      type: 'string',
      value: '<name>',
      choices: ['react', 'vue', 'svelte', 'solid'],
      description: 'Scaffold with react, vue, svelte, or solid',
    },
    starter: {
      type: 'string',
      value: '<name>',
      choices: ['sqlite', 'postgresql', 'mysql', 'static'],
      description: 'Scaffold the sqlite, postgresql, mysql, or static starter',
    },
    deploy: {
      type: 'string',
      value: '<target>',
      choices: ['cloudflare', 'void', 'none'],
      description: 'Deploy to cloudflare, void, or none',
    },
    github: {
      type: 'boolean',
      description: 'Create the GitHub Actions deploy workflow and set up coding agents',
    },
    // The defaults, accepted without effect as before the command table.
    install: { type: 'boolean', hidden: true, description: 'Install dependencies (the default)' },
    'no-tsconfig': {
      type: 'boolean',
      hidden: true,
      description: 'Leave tsconfig.json (the default)',
    },
    'no-github': { type: 'boolean', hidden: true, description: 'Skip the workflow (the default)' },
    // Retired; the converter accepts `vite-plus` without effect and explains any other value.
    toolchain: { type: 'string', hidden: true, description: 'Retired' },
  },
  examples: [
    ['void init', 'Scaffold or configure the current project'],
    ['void init --framework react --starter sqlite --deploy none', 'Scaffold without prompts'],
    ['void init --github', 'Scaffold the GitHub Actions deploy workflow'],
  ],
  run: async (input) => {
    const { runInitCommand, toInitArgs } = await import('../init.ts');
    const initArgs = toInitArgs(input);
    // Errors set the exit code instead of exiting, so output from finished steps stays.
    await runInitCommand(input.root, initArgs).catch(async (error: unknown) => {
      const [{ log }, { formatCloudflareUserMessage }] = await Promise.all([
        import('../output.ts'),
        import('../cloudflare-user-output.ts'),
      ]);
      log.error(
        formatCloudflareUserMessage(error instanceof Error ? error.message : String(error)),
      );
      process.exitCode = 1;
    });
  },
});
