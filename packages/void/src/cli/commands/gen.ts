import { defineCommand } from '../cli-command.ts';
import type { CliCommand, CliInput } from '../cli-command.ts';

async function runGen(input: CliInput): Promise<void> {
  const [{ toGenArgs }, { runGenCommand }] = await Promise.all([
    import('../gen-args.ts'),
    import('../gen.ts'),
  ]);
  await runGenCommand(input.root, toGenArgs(input));
}

export const genCommand: CliCommand = defineCommand({
  description: 'Scaffold routes, models, background jobs, and framework entries',
  subcommands: {
    model: defineCommand({
      description: 'Scaffold a Drizzle table, API routes, and DB types',
      summary: 'Scaffold a Drizzle table, list/create/get API routes, and database types.',
      args: ['<name>', '[columns...]'],
      examples: [['void gen model post title:string body:text', 'Create a model']],
      prompt: { followUp: { type: 'repeat-input', placeholder: 'name:type or name:type?' } },
      run: runGen,
    }),
    migration: defineCommand({
      description: 'Generate an empty migration file',
      args: ['<name>'],
      run: runGen,
    }),
    route: defineCommand({
      description: 'Generate a route with handler exports',
      args: ['<path>'],
      options: {
        methods: {
          type: 'string',
          value: '<list>',
          description: 'Comma-separated methods (default: get)',
        },
      },
      examples: [['void gen route api/posts --methods get,post', 'Create a route']],
      prompt: {
        followUp: {
          type: 'multi-select',
          flag: '--methods',
          options: [
            { value: 'get', label: 'GET', selected: true },
            { value: 'post', label: 'POST' },
            { value: 'put', label: 'PUT' },
            { value: 'patch', label: 'PATCH' },
            { value: 'delete', label: 'DELETE' },
          ],
        },
      },
      run: runGen,
    }),
    middleware: defineCommand({
      description: 'Generate a numbered middleware file',
      args: ['<name>'],
      run: runGen,
    }),
    ssr: defineCommand({
      description: 'Generate SSR entry, client, and App component',
      options: {
        react: { type: 'boolean', prompt: true, description: 'Use React' },
        vue: { type: 'boolean', prompt: true, description: 'Use Vue' },
        svelte: { type: 'boolean', prompt: true, description: 'Use Svelte' },
        solid: { type: 'boolean', prompt: true, description: 'Use Solid' },
      },
      run: runGen,
    }),
    cron: defineCommand({
      description: 'Generate a cron job file',
      args: ['<name>'],
      run: runGen,
    }),
    queue: defineCommand({
      description: 'Generate a queue consumer file',
      args: ['<name>'],
      run: runGen,
    }),
  },
});
