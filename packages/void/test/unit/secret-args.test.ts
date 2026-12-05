import { describe, expect, it } from 'vite-plus/test';
import { parseSecretArgs } from '../../src/cli/secret-args.ts';

describe('parseSecretArgs', () => {
  it('parses put with project', () => {
    expect(parseSecretArgs(['put', 'API_KEY', '--project', 'my-app'])).toEqual({
      action: 'put',
      name: 'API_KEY',
      value: undefined,
      projectName: 'my-app',
    });
  });

  it('parses put KEY=value inline form', () => {
    expect(parseSecretArgs(['put', 'API_KEY=abc123'])).toEqual({
      action: 'put',
      name: 'API_KEY',
      value: 'abc123',
      projectName: undefined,
    });
  });

  it('parses delete without project', () => {
    expect(parseSecretArgs(['delete', 'API_KEY'])).toEqual({
      action: 'delete',
      name: 'API_KEY',
      projectName: undefined,
    });
  });

  it('errors on extra delete positional value', () => {
    expect(() => parseSecretArgs(['delete', 'API_KEY', 'extra'])).toThrow(
      'secret: Usage: void secret delete <name> [--project <name> | --preview].',
    );
  });

  it('errors on missing put name', () => {
    expect(() => parseSecretArgs(['put'])).toThrow(
      'secret: Usage: void secret put <name> [--project <name> | --preview].',
    );
  });

  it('errors on malformed put KEY= form', () => {
    expect(() => parseSecretArgs(['put', 'API_KEY='])).toThrow(
      'secret: Usage: void secret put <name> [--project <name> | --preview].',
    );
  });

  it('errors on extra put positional value', () => {
    expect(() => parseSecretArgs(['put', 'API_KEY', 'abc123'])).toThrow(
      'secret: Usage: void secret put <name> [--project <name> | --preview].',
    );
  });

  it('parses list without project', () => {
    expect(parseSecretArgs(['list'])).toEqual({
      action: 'list',
      projectName: undefined,
    });
  });

  it('parses list with project', () => {
    expect(parseSecretArgs(['list', '--project', 'my-app'])).toEqual({
      action: 'list',
      projectName: 'my-app',
    });
  });

  it('errors on list with extra positional', () => {
    expect(() => parseSecretArgs(['list', 'extra'])).toThrow(
      'secret: Usage: void secret list [--project <name> | --preview].',
    );
  });

  it('errors on unknown action', () => {
    expect(() => parseSecretArgs(['unknown'])).toThrow(
      'secret: Usage: void secret <list|put|delete|sync> ...',
    );
  });

  it('errors on unsupported set action', () => {
    expect(() => parseSecretArgs(['set', 'API_KEY'])).toThrow(
      'secret: Usage: void secret <list|put|delete|sync> ...',
    );
  });

  it('parses sync with file path', () => {
    expect(parseSecretArgs(['sync', '.dev.vars'])).toEqual({
      action: 'sync',
      file: '.dev.vars',
      projectName: undefined,
    });
  });

  it('parses sync with project', () => {
    expect(parseSecretArgs(['sync', '.env', '--project', 'my-app'])).toEqual({
      action: 'sync',
      file: '.env',
      projectName: 'my-app',
    });
  });

  it('errors on missing sync file path', () => {
    expect(() => parseSecretArgs(['sync'])).toThrow(
      'secret: Usage: void secret sync <file> [--project <name> | --preview] [--yes].',
    );
  });

  it('errors on extra sync positional', () => {
    expect(() => parseSecretArgs(['sync', '.env', 'extra'])).toThrow(
      'secret: Usage: void secret sync <file> [--project <name> | --preview] [--yes].',
    );
  });

  it('parses sync with --yes', () => {
    expect(parseSecretArgs(['sync', '.env', '--yes'])).toEqual({
      action: 'sync',
      file: '.env',
      projectName: undefined,
      yes: true,
    });
  });

  it('rejects --yes on other subcommands', () => {
    expect(() => parseSecretArgs(['list', '--yes'])).toThrow(
      'secret: `void secret list` does not support --yes.',
    );
  });

  it('parses --preview on every subcommand', () => {
    expect(parseSecretArgs(['put', 'API_KEY', '--preview'])).toMatchObject({
      action: 'put',
      name: 'API_KEY',
      preview: true,
    });
    expect(parseSecretArgs(['list', '--preview'])).toMatchObject({ preview: true });
    expect(parseSecretArgs(['delete', 'API_KEY', '--preview'])).toMatchObject({ preview: true });
    expect(parseSecretArgs(['sync', '.env', '--preview', '--yes'])).toMatchObject({
      preview: true,
      yes: true,
    });
    expect(parseSecretArgs(['list'])).not.toHaveProperty('preview', true);
  });

  it('rejects --preview with --project', () => {
    expect(() => parseSecretArgs(['list', '--preview', '--project', 'my-app'])).toThrow(
      'secret: --preview sets the secrets of direct Cloudflare Previews and does not take --project.',
    );
  });

  it('selects a Preview with --name', () => {
    expect(parseSecretArgs(['put', 'API_KEY', '--preview', '--name', 'pr-42'])).toEqual({
      action: 'put',
      name: 'API_KEY',
      preview: true,
      previewName: 'pr-42',
    });
    expect(() => parseSecretArgs(['list', '--name', 'pr-42'])).toThrow(
      'secret: --name selects a Preview and requires --preview.',
    );
    expect(() => parseSecretArgs(['list', '--preview', '--name', ' '])).toThrow(
      'secret: --name requires a Preview name.',
    );
  });
});
