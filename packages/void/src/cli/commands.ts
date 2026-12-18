// Every `void` command, in the order help and the menu list them.

import { defineCommand } from './cli-command.ts';
import type { CliCommand } from './cli-command.ts';
import { accountCommand } from './commands/account.ts';
import { authCommand } from './commands/auth.ts';
import { buildCommand } from './commands/build.ts';
import { cloudflareCommand } from './commands/cloudflare.ts';
import { connectCommand } from './commands/connect.ts';
import { dbCommand } from './commands/db.ts';
import { deployCommand } from './commands/deploy.ts';
import { domainCommand } from './commands/domain.ts';
import { emailCommand } from './commands/email.ts';
import { envCommand } from './commands/env.ts';
import { flagsCommand } from './commands/flags.ts';
import { genCommand } from './commands/gen.ts';
import { githubCommand } from './commands/github.ts';
import { helpCommand } from './commands/help.ts';
import { infoCommand } from './commands/info.ts';
import { initCommand } from './commands/init.ts';
import { migrateCommand } from './commands/migrate.ts';
import { platformCommand } from './commands/platform.ts';
import { prepareCommand } from './commands/prepare.ts';
import { projectCommand } from './commands/project.ts';
import { secretCommand } from './commands/secret.ts';

export const voidCommand: CliCommand = defineCommand({
  description: 'Build, deploy, and manage Void apps',
  subcommands: {
    init: initCommand,
    migrate: migrateCommand,
    info: infoCommand,
    connect: connectCommand,
    deploy: deployCommand,
    auth: authCommand,
    account: accountCommand,
    platform: platformCommand,
    cloudflare: cloudflareCommand,
    project: projectCommand,
    secret: secretCommand,
    flags: flagsCommand,
    domain: domainCommand,
    email: emailCommand,
    github: githubCommand,
    build: buildCommand,
    db: dbCommand,
    env: envCommand,
    gen: genCommand,
    prepare: prepareCommand,
    help: helpCommand,
  },
});
