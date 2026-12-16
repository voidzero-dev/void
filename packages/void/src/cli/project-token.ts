import { outro } from '@voidzero-dev/vite-plus-prompts';
import { getToken } from './auth.ts';
import { PlatformClient } from './client.ts';
import type { IssuedProjectDeployCredentialResponse } from './client.ts';
import { printSuccess, dim, tablePrefix, log } from './output.ts';
import type { ProjectArgs } from './project-args.ts';
import { readProjectConfig } from './project.ts';
import { requireProjectBySlug } from './resolve-project.ts';

type TokenArgs = Extract<ProjectArgs, { subcommand: 'token' }>;

async function resolveTarget(root: string, args: TokenArgs) {
  const humanToken = getToken(root);
  if (!humanToken) {
    throw new Error('project: Sign in with a human account before managing CI credentials.');
  }
  const client = new PlatformClient(humanToken, { root });
  if (args.projectSlug) {
    const resolved = await requireProjectBySlug(client, args.projectSlug);
    return { client, projectId: resolved.projectId, slug: args.projectSlug };
  }
  const linked = readProjectConfig(root);
  if (!linked) {
    throw new Error('project: No linked project. Pass --project <name>.');
  }
  return { client, projectId: linked.projectId, slug: linked.slug };
}

/** What a credential can do, as `token list` and `create` show it. */
function describeAccess(scopes: ReadonlyArray<string> = []): string {
  return scopes.includes('secrets') ? 'deploy, secrets' : 'deploy';
}

function printIssued(
  args: TokenArgs,
  result: IssuedProjectDeployCredentialResponse,
  apiUrl: string,
) {
  if (args.json) {
    console.log(JSON.stringify({ ...result, apiUrl }));
    return;
  }
  log.info(
    `Credential ${result.id} (${describeAccess(result.scopes)}) is valid until ${result.expiresAt}.`,
  );
  log.warn('Copy this token now. Void will not display it again.');
  console.log(`\nVOID_TOKEN=${result.token}\nVOID_API_URL=${apiUrl}\n`);
  printSuccess('Project credential created.');
}

export async function runProjectTokenCommand(root: string, args: TokenArgs): Promise<void> {
  if (!args.json) {
    console.log();
  }
  const { client, projectId, slug } = await resolveTarget(root, args);
  if (args.action === 'create') {
    const result = await client.createProjectToken(projectId, {
      ...(args.name ? { name: args.name } : {}),
      ...(args.expiresInDays ? { expiresInDays: args.expiresInDays } : {}),
      ...(args.scopes.length > 0 ? { scopes: args.scopes } : {}),
    });
    // A platform that predates scopes ignores the request and issues a
    // deploy-only token. Don't hand CI a token that can't do what was asked.
    if (args.scopes.some((scope) => !result.scopes?.includes(scope))) {
      const unsupported =
        'project: This platform cannot issue tokens with --allow secrets. Ask its administrator to upgrade it.';
      try {
        await client.revokeProjectToken(projectId, result.id);
      } catch (error) {
        throw new Error(
          `${unsupported} It issued deploy-only credential ${result.id}, which could not be revoked: run \`void project token revoke ${result.id}\`.`,
          { cause: error },
        );
      }
      throw new Error(unsupported);
    }
    printIssued(args, result, client.apiUrl);
  } else if (args.action === 'renew') {
    printIssued(
      args,
      await client.renewProjectToken(projectId, args.credentialId, args.expiresInDays),
      client.apiUrl,
    );
  } else if (args.action === 'revoke') {
    await client.revokeProjectToken(projectId, args.credentialId);
    if (args.json) {
      console.log(JSON.stringify({ ok: true, id: args.credentialId }));
    } else {
      printSuccess(`Revoked ${args.credentialId}.`);
    }
  } else {
    const rows = await client.listProjectTokens(projectId);
    if (args.json) {
      console.log(JSON.stringify(rows));
      return;
    }
    const prefix = tablePrefix();
    console.log(prefix);
    console.log(
      `${prefix}${dim('id                                    status   expires     access           name')}`,
    );
    for (const row of rows) {
      const status = row.revokedAt
        ? 'revoked'
        : Date.parse(row.expiresAt) <= Date.now()
          ? 'expired'
          : 'active';
      console.log(
        `${prefix}${row.id.padEnd(38)}${status.padEnd(9)}${row.expiresAt.slice(0, 10)}  ${describeAccess(row.scopes).padEnd(17)}${row.name}`,
      );
    }
    if (rows.length === 0) {
      log.info('No CI deploy credentials.');
    }
  }
  if (!args.json) {
    outro(`${slug} — project-scoped CI credentials`);
  }
}
