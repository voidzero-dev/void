import { parseArgs } from 'node:util';
import type { SubcommandDef } from './subcommand-prompt.ts';

export const secretSubcommands: Array<SubcommandDef> = [
  { name: 'list', description: 'List project secrets' },
  { name: 'put', arg: '<name>', description: 'Set a project secret' },
  { name: 'delete', arg: '<name>', description: 'Delete a project secret' },
  { name: 'sync', arg: '<file>', description: 'Sync secrets from a dotenv file' },
];

type SecretTarget = { projectName?: string; preview?: boolean; previewName?: string };

export type SecretArgs =
  | ({ action: 'list' } & SecretTarget)
  | ({ action: 'put'; name: string; value?: string } & SecretTarget)
  | ({ action: 'delete'; name: string } & SecretTarget)
  | ({ action: 'sync'; file: string; yes?: boolean } & SecretTarget);

export function parseSecretArgs(args: Array<string>): SecretArgs {
  const parsed = parseArgs({
    args,
    options: {
      project: { type: 'string' },
      yes: { type: 'boolean' },
      preview: { type: 'boolean' },
      name: { type: 'string' },
    },
    allowPositionals: true,
    strict: true,
    tokens: true,
  });

  const tokens = parsed.tokens ?? [];
  const projectTokens = tokens.filter((t) => t.kind === 'option' && t.name === 'project');
  if (projectTokens.length > 1) {
    throw new Error('secret: --project can only be specified once.');
  }
  const yesTokens = tokens.filter((t) => t.kind === 'option' && t.name === 'yes');
  if (yesTokens.length > 1) {
    throw new Error('secret: --yes can only be specified once.');
  }

  if (tokens.filter((t) => t.kind === 'option' && t.name === 'preview').length > 1) {
    throw new Error('secret: --preview can only be specified once.');
  }
  const preview = parsed.values.preview === true ? true : undefined;

  if (tokens.filter((t) => t.kind === 'option' && t.name === 'name').length > 1) {
    throw new Error('secret: --name can only be specified once.');
  }
  const previewName = parsed.values.name?.trim();
  if (previewName !== undefined && !preview) {
    throw new Error('secret: --name selects a Preview and requires --preview.');
  }
  if (previewName !== undefined && (!previewName || previewName.startsWith('-'))) {
    throw new Error('secret: --name requires a Preview name.');
  }

  const projectValue = parsed.values.project;
  const projectName = typeof projectValue === 'string' ? projectValue : undefined;
  if (projectName?.startsWith('-')) {
    throw new Error('secret: --project requires a name.');
  }

  if (preview && projectName) {
    throw new Error(
      'secret: --preview sets the secrets of direct Cloudflare Previews and does not take --project.',
    );
  }

  const target: SecretTarget = {
    ...(projectName === undefined ? {} : { projectName }),
    ...(preview ? { preview } : {}),
    ...(previewName ? { previewName } : {}),
  };

  const [action, name, value, extra] = parsed.positionals;
  if (parsed.values.yes && action !== 'sync') {
    throw new Error(`secret: \`void secret ${action}\` does not support --yes.`);
  }
  if (extra) {
    throw new Error(`secret: Unexpected argument '${extra}'.`);
  }

  if (action === 'list') {
    if (name) {
      throw new Error('secret: Usage: void secret list [--project <name> | --preview].');
    }
    return { action, ...target };
  }

  if (action === 'put') {
    if (!name) {
      throw new Error('secret: Usage: void secret put <name> [--project <name> | --preview].');
    }
    if (value) {
      throw new Error('secret: Usage: void secret put <name> [--project <name> | --preview].');
    }
    const eqIndex = name.indexOf('=');
    if (eqIndex === -1) {
      return { action, name, ...target };
    }

    const key = name.slice(0, eqIndex);
    const inlineValue = name.slice(eqIndex + 1);
    if (!key || !inlineValue) {
      throw new Error('secret: Usage: void secret put <name> [--project <name> | --preview].');
    }
    return { action, name: key, value: inlineValue, ...target };
  }

  if (action === 'delete') {
    if (!name) {
      throw new Error('secret: Usage: void secret delete <name> [--project <name> | --preview].');
    }
    if (value) {
      throw new Error('secret: Usage: void secret delete <name> [--project <name> | --preview].');
    }
    return { action, name, ...target };
  }

  if (action === 'sync') {
    if (!name) {
      throw new Error(
        'secret: Usage: void secret sync <file> [--project <name> | --preview] [--yes].',
      );
    }
    if (value) {
      throw new Error(
        'secret: Usage: void secret sync <file> [--project <name> | --preview] [--yes].',
      );
    }
    return { action, file: name, ...target, yes: parsed.values.yes };
  }

  throw new Error('secret: Usage: void secret <list|put|delete|sync> ...');
}
