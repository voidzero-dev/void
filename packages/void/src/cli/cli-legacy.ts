// Temporary: the command groups not yet on the command table. Removed once they move.

import { formatCloudflareUserMessage } from './cloudflare-user-output.ts';
import { dbSubcommands, parseDbArgs } from './db-args.ts';
import { emailSubcommands, parseEmailArgs } from './email-args.ts';
import { genSubcommands, parseGenArgs } from './gen-args.ts';
import { githubSubcommands, parseGithubArgs } from './github-args.ts';
import { getHelpPath, printHelpPage } from './help.ts';
import { PromptInputClosedError } from './interactive-prompts.ts';
import { OperatorClientError } from './operator-client.ts';
import { formatUrl, pc, log } from './output.ts';
import { parsePlatformArgs, platformSubcommands } from './platform-args.ts';
import { projectSubcommands, parseProjectArgs } from './project-args.ts';
import type { SubcommandDef, SubcommandResult } from './subcommand-prompt.ts';

let args: Array<string> = [];

function buildArgs(result: SubcommandResult, trailingArgs: Array<string>): Array<string> {
  const out = [result.subcommand];
  if (result.arg) {
    out.push(result.arg);
  }
  if (result.extraArgs) {
    out.push(...result.extraArgs);
  }
  if (result.flags) {
    for (const [flag, value] of Object.entries(result.flags)) {
      out.push(flag);
      if (typeof value === 'string') {
        out.push(value);
      }
    }
  }
  for (const a of trailingArgs) {
    if (a.startsWith('-')) {
      out.push(a);
    }
  }
  return out;
}

async function runSubcommandGroup<T>(
  command: string,
  subcommands: Array<SubcommandDef>,
  parse: (args: Array<string>) => T,
  run: (root: string, parsed: T) => Promise<void>,
) {
  const root = process.cwd();
  const sub = args[1];
  const hasNamedSubcommand = args
    .slice(1)
    .some((arg) => subcommands.some(({ name }) => name === arg));
  try {
    if (
      (!sub || (sub.startsWith('-') && !hasNamedSubcommand)) &&
      process.stdin.isTTY &&
      !args.includes('--json')
    ) {
      const { promptSubcommand } = await import('./subcommand-prompt.ts');
      if (command === 'platform' && !sub) {
        log.info(
          'A Void platform lets a team deploy Void apps to a shared Cloudflare account.\n' +
            'This command sets up and manages platforms. Join with `void connect <url>`.\n' +
            `Docs: ${formatUrl('https://void.cloud/guide/self-hosted-platform')}`,
        );
      }
      const result = await promptSubcommand(command, subcommands);
      if (!result) {
        process.exit(0);
      }
      await run(root, parse(buildArgs(result, args.slice(1))));
    } else {
      await run(root, parse(args.slice(1)));
    }
  } catch (err) {
    if (
      (command === 'platform' || err instanceof PromptInputClosedError) &&
      args.includes('--json')
    ) {
      console.error(
        JSON.stringify(
          err instanceof OperatorClientError
            ? err.toJSON()
            : {
                error: 'invalid_command',
                message: err instanceof Error ? err.message : String(err),
              },
        ),
      );
      process.exit(1);
    }
    const message = formatCloudflareUserMessage(err instanceof Error ? err.message : String(err));
    if (
      command === 'project' &&
      (args[1] === 'zero-trust' || args[1] === 'security') &&
      args.includes('--json')
    ) {
      const status = (err as { status?: unknown }).status;
      const code = (err as { code?: unknown }).code;
      const details = (err as { details?: unknown }).details;
      console.error(
        JSON.stringify({
          ...(details !== null && typeof details === 'object' && !Array.isArray(details)
            ? details
            : {}),
          error: typeof code === 'string' ? code : 'invalid_command',
          message,
          ...(typeof status === 'number' ? { status } : {}),
        }),
      );
      process.exit(1);
    }
    if (command === 'platform') {
      const platformMessage = message.replace(/^platform:/, pc.bold(pc.red('platform:')));
      console.error(
        err instanceof OperatorClientError && err.details !== undefined
          ? `${platformMessage}\nDetails:\n${JSON.stringify(err.details, null, 2)}`
          : platformMessage,
      );
    } else if (err instanceof PromptInputClosedError) {
      console.error(message);
    } else {
      log.error(message, args.includes('--json') ? { output: process.stderr } : undefined);
    }
    process.exit(1);
  }
}

const subcommandGroups = {
  platform: () =>
    runSubcommandGroup('platform', platformSubcommands, parsePlatformArgs, (root, parsed) =>
      import('./platform-cmd.ts').then(({ runPlatformCommand }) =>
        runPlatformCommand(root, parsed),
      ),
    ),
  project: () =>
    runSubcommandGroup('project', projectSubcommands, parseProjectArgs, (root, parsed) =>
      import('./project-cmd.ts').then(({ runProjectCommand }) => runProjectCommand(root, parsed)),
    ),
  email: () =>
    runSubcommandGroup('email', emailSubcommands, parseEmailArgs, (root, parsed) =>
      import('./email.ts').then(({ runEmailCommand }) => runEmailCommand(root, parsed)),
    ),
  db: () =>
    runSubcommandGroup('db', dbSubcommands, parseDbArgs, async (root, parsed) => {
      if (parsed.action === 'execute' && parsed.json) {
        const { runJsonCommandProcess } = await import('./json-command-process.ts');
        await runJsonCommandProcess(root, args);
      } else {
        const { runDbCommand } = await import('./db.ts');
        await runDbCommand(root, parsed);
      }
    }),
  gen: () =>
    runSubcommandGroup('gen', genSubcommands, parseGenArgs, (root, parsed) =>
      import('./gen.ts').then(({ runGenCommand }) => runGenCommand(root, parsed)),
    ),
  github: () =>
    runSubcommandGroup('github', githubSubcommands, parseGithubArgs, (root, parsed) =>
      import('./github-cmd.ts').then(({ runGithubCommand }) => runGithubCommand(root, parsed)),
    ),
};

export async function runLegacyCli(argv: Array<string>): Promise<void> {
  args = argv;
  const helpPath = getHelpPath(args);
  if (helpPath) {
    try {
      printHelpPage(helpPath);
    } catch (err) {
      log.error(formatCloudflareUserMessage(err instanceof Error ? err.message : String(err)));
      process.exit(1);
    }
    return;
  }
  await subcommandGroups[args[0] as keyof typeof subcommandGroups]();
}
