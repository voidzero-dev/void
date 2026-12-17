import { describe, expect, it } from 'vite-plus/test';
import { parseEmailArgs } from '../../src/cli/email-args.ts';

describe('parseEmailArgs', () => {
  it('parses usage', () => {
    expect(parseEmailArgs(['usage'])).toEqual({
      subcommand: 'usage',
      projectSlug: undefined,
      limit: undefined,
      address: undefined,
    });
  });

  it('parses logs with --limit', () => {
    expect(parseEmailArgs(['logs', '--limit', '50'])).toEqual({
      subcommand: 'logs',
      projectSlug: undefined,
      limit: 50,
      address: undefined,
    });
  });

  it('parses destinations with --project', () => {
    expect(parseEmailArgs(['destinations', '--project', 'my-app'])).toEqual({
      subcommand: 'destinations',
      projectSlug: 'my-app',
      limit: undefined,
      address: undefined,
    });
  });

  it('parses allow with address and --project', () => {
    expect(parseEmailArgs(['allow', 'user@example.com', '--project', 'my-app'])).toEqual({
      subcommand: 'allow',
      projectSlug: 'my-app',
      limit: undefined,
      address: 'user@example.com',
    });
  });

  it('parses disallow with address', () => {
    expect(parseEmailArgs(['disallow', 'user@example.com'])).toEqual({
      subcommand: 'disallow',
      projectSlug: undefined,
      limit: undefined,
      address: 'user@example.com',
    });
  });

  it('errors on missing subcommand', () => {
    expect(() => parseEmailArgs([])).toThrow(
      'email: Usage: void email <usage|logs|destinations|allow|disallow|alias|domain|status|setup>.',
    );
  });

  it('errors on unknown subcommand', () => {
    expect(() => parseEmailArgs(['nope'])).toThrow(/email: Usage:/);
    expect(() => parseEmailArgs(['nope'])).toThrow('|disallow|alias|domain|');
  });

  it('errors when allow is missing the address', () => {
    expect(() => parseEmailArgs(['allow'])).toThrow(
      'email: Usage: void email allow <address> [--project <name>].',
    );
  });

  it('errors when disallow is missing the address', () => {
    expect(() => parseEmailArgs(['disallow'])).toThrow(/void email disallow <address>/);
  });

  it('errors on non-numeric --limit', () => {
    expect(() => parseEmailArgs(['logs', '--limit', 'abc'])).toThrow(
      /--limit must be a positive integer/,
    );
  });

  it('errors on zero --limit', () => {
    expect(() => parseEmailArgs(['logs', '--limit', '0'])).toThrow(
      /--limit must be a positive integer/,
    );
  });

  it('errors when allow or disallow receives more than one positional argument', () => {
    for (const sub of ['allow', 'disallow']) {
      expect(() => parseEmailArgs([sub, 'a@x.dev', 'b@y.dev'])).toThrow(
        "email: Unexpected argument 'b@y.dev'.",
      );
    }
  });

  // The old parser read any unknown word or flag as the address, which the read-only
  // subcommands then ignored.
  it('rejects arguments and options a subcommand does not take', () => {
    expect(() => parseEmailArgs(['usage', 'extra'])).toThrow("email: Unexpected argument 'extra'.");
    expect(() => parseEmailArgs(['logs', '--follow'])).toThrow("email: Unknown option '--follow'.");
    expect(() => parseEmailArgs(['usage', '--limit', '5'])).toThrow(
      "email: Unknown option '--limit'.",
    );
    expect(() => parseEmailArgs(['setup', '--project', 'my-app'])).toThrow(
      "email: Unknown option '--project'.",
    );
  });

  it('parses status and setup with --platform cloudflare (space and = forms)', () => {
    expect(parseEmailArgs(['status', '--platform', 'cloudflare'])).toEqual({
      subcommand: 'status',
      projectSlug: undefined,
      limit: undefined,
      address: undefined,
      platform: 'cloudflare',
    });
    expect(parseEmailArgs(['setup', '--platform=cloudflare'])).toEqual({
      subcommand: 'setup',
      projectSlug: undefined,
      limit: undefined,
      address: undefined,
      platform: 'cloudflare',
    });
  });

  it('parses --platform void', () => {
    expect(parseEmailArgs(['setup', '--platform', 'void'])).toEqual({
      subcommand: 'setup',
      projectSlug: undefined,
      limit: undefined,
      address: undefined,
      platform: 'void',
    });
    expect(parseEmailArgs(['status', '--platform=void']).platform).toBe('void');
    // The platform-only subcommands are the platform already, so naming it is a no-op
    // there — unlike `cloudflare`, which they reject.
    expect(parseEmailArgs(['usage', '--platform', 'void', '--project', 'my-app'])).toMatchObject({
      subcommand: 'usage',
      projectSlug: 'my-app',
      platform: 'void',
    });
  });

  it('parses status and setup without a platform (the platform shape)', () => {
    expect(parseEmailArgs(['status'])).toMatchObject({ subcommand: 'status' });
    expect(parseEmailArgs(['status']).platform).toBeUndefined();
  });

  it('errors on --platform without a value or with another value', () => {
    expect(() => parseEmailArgs(['setup', '--platform'])).toThrow(
      'email: --platform requires a value.',
    );
    expect(() => parseEmailArgs(['setup', '--platform', '--limit', '3'])).toThrow(
      /--platform requires a value/,
    );
    expect(() => parseEmailArgs(['setup', '--platform=', 'cloudflare'])).toThrow(
      'email: --platform requires a value.',
    );
    expect(() => parseEmailArgs(['setup', '--platform', 'vercel'])).toThrow(
      'email: --platform must be cloudflare or void.',
    );
  });

  it('errors on --project without a value', () => {
    expect(() => parseEmailArgs(['usage', '--project'])).toThrow(
      'email: --project requires a value.',
    );
    // A value that starts with `-` is the next flag, not a project name.
    expect(() => parseEmailArgs(['usage', '--project', '--limit', '5'])).toThrow(
      'email: --project requires a value.',
    );
    expect(() => parseEmailArgs(['destinations', '--project'])).toThrow(
      /--project requires a value/,
    );
  });

  it('errors on --project with an empty or whitespace-only value, same message as a bare flag', () => {
    const message = 'email: --project requires a value.';
    expect(() => parseEmailArgs(['disallow', 'a@x.dev', '--project='])).toThrow(message);
    expect(() => parseEmailArgs(['disallow', 'a@x.dev', '--project', ''])).toThrow(message);
    expect(() => parseEmailArgs(['disallow', 'a@x.dev', '--project', '   '])).toThrow(message);
    expect(() => parseEmailArgs(['allow', 'a@x.dev', '--project=  '])).toThrow(message);
  });

  // Same rule as `void deploy` and this file's `--platform`: the last value never wins,
  // so a wrapper's override and a caller's cannot silently disagree about the target.
  it('errors when --project is repeated, even if the final value is valid', () => {
    const message = 'email: --project can only be specified once.';
    expect(() =>
      parseEmailArgs(['disallow', 'a@x.dev', '--project', 'a', '--project', 'b']),
    ).toThrow(message);
    expect(() => parseEmailArgs(['allow', 'a@x.dev', '--project=a', '--project=a'])).toThrow(
      message,
    );
    expect(() => parseEmailArgs(['destinations', '--project', 'a', '--project=b'])).toThrow(
      message,
    );
  });

  it('errors on --limit without a value', () => {
    expect(() => parseEmailArgs(['logs', '--limit'])).toThrow('email: --limit requires a value.');
    expect(() => parseEmailArgs(['logs', '--limit', '--project', 'my-app'])).toThrow(
      'email: --limit requires a value.',
    );
    // The value check still applies once a value is present.
    expect(() => parseEmailArgs(['logs', '--limit=abc'])).toThrow(
      /--limit must be a positive integer \(got 'abc'\)/,
    );
  });

  it('parses --project=<name> and --limit=<n>', () => {
    expect(parseEmailArgs(['usage', '--project=foo'])).toEqual({
      subcommand: 'usage',
      projectSlug: 'foo',
      limit: undefined,
      address: undefined,
      platform: undefined,
    });
    expect(parseEmailArgs(['logs', '--limit=5'])).toEqual({
      subcommand: 'logs',
      projectSlug: undefined,
      limit: 5,
      address: undefined,
      platform: undefined,
    });
  });

  it('errors when --platform is repeated, even if the final value is valid', () => {
    expect(() =>
      parseEmailArgs(['setup', '--platform', 'cloudflare', '--platform', 'cloudflare']),
    ).toThrow('email: --platform can only be specified once.');
    expect(() => parseEmailArgs(['setup', '--platform', 'void', '--platform', 'void'])).toThrow(
      'email: --platform can only be specified once.',
    );
  });

  it('rejects --platform cloudflare on the platform-only subcommands', () => {
    for (const sub of ['usage', 'logs', 'destinations']) {
      expect(() => parseEmailArgs([sub, '--platform', 'cloudflare'])).toThrow(
        /--platform cloudflare applies to `void email status` and `void email setup` only/,
      );
    }
    expect(() => parseEmailArgs(['allow', 'a@x.dev', '--platform', 'cloudflare'])).toThrow(
      /applies to `void email status` and `void email setup` only/,
    );
  });

  it('rejects --project and a positional argument on status and setup', () => {
    expect(() => parseEmailArgs(['setup', '--platform', 'cloudflare', '--project', 'x'])).toThrow(
      "email: Unknown option '--project'.",
    );
    expect(() => parseEmailArgs(['status', 'acme.com', '--platform', 'cloudflare'])).toThrow(
      "email: Unexpected argument 'acme.com'.",
    );
  });

  it('parses alias with and without a name', () => {
    expect(parseEmailArgs(['alias'])).toEqual({
      subcommand: 'alias',
      projectSlug: undefined,
      limit: undefined,
      address: undefined,
      platform: undefined,
    });
    expect(parseEmailArgs(['alias', 'short', '--project', 'my-app'])).toEqual({
      subcommand: 'alias',
      projectSlug: 'my-app',
      limit: undefined,
      address: 'short',
      platform: undefined,
    });
  });

  it('parses alias --yes before or after the name', () => {
    expect(parseEmailArgs(['alias', 'short', '--yes'])).toEqual({
      subcommand: 'alias',
      projectSlug: undefined,
      limit: undefined,
      address: 'short',
      platform: undefined,
      yes: true,
    });
    expect(parseEmailArgs(['alias', '--yes', 'short'])).toMatchObject({
      address: 'short',
      yes: true,
    });
    // Without a name there is nothing to confirm; the flag is harmless.
    expect(parseEmailArgs(['alias', '--yes'])).toMatchObject({
      address: undefined,
      yes: true,
    });
  });

  it('errors when alias receives more than one name', () => {
    expect(() => parseEmailArgs(['alias', 'one', 'two'])).toThrow(
      "email: Unexpected argument 'two'.",
    );
  });

  it('rejects --platform cloudflare on alias', () => {
    expect(() => parseEmailArgs(['alias', '--platform', 'cloudflare'])).toThrow(
      'email: --platform cloudflare applies to `void email status` and `void email setup` only (`alias` is a Void platform command).',
    );
  });

  it('accepts --yes on alias only', () => {
    for (const args of [
      ['allow', 'a@x.dev', '--yes'],
      ['disallow', 'a@x.dev', '--yes'],
      ['usage', '--yes'],
    ]) {
      expect(() => parseEmailArgs(args)).toThrow("email: Unknown option '--yes'.");
    }
  });

  it('rejects --backend', () => {
    for (const flags of [['--backend'], ['--backend', 'cloudflare'], ['--backend=cloudflare']]) {
      expect(() => parseEmailArgs(['status', ...flags])).toThrow(
        "email: Unknown option '--backend'.",
      );
    }
  });
});
