import { describe, expect, it } from 'vite-plus/test';
import { parseEmailArgs } from '../../src/cli/email-args.ts';

/** The nested `void email domain <verb>` group: one subcommand per verb. */
describe('parseEmailArgs — domain group', () => {
  it('parses domain add with a domain', () => {
    expect(parseEmailArgs(['domain', 'add', 'acme.com'])).toEqual({
      subcommand: 'domain',
      domainVerb: 'add',
      domain: 'acme.com',
      projectSlug: undefined,
      limit: undefined,
      platform: undefined,
    });
  });

  it('parses status, sync and remove with a domain, and list without one', () => {
    for (const verb of ['status', 'sync', 'remove'] as const) {
      expect(parseEmailArgs(['domain', verb, 'mail.acme.com'])).toMatchObject({
        subcommand: 'domain',
        domainVerb: verb,
        domain: 'mail.acme.com',
      });
    }
    expect(parseEmailArgs(['domain', 'list'])).toMatchObject({
      subcommand: 'domain',
      domainVerb: 'list',
      domain: undefined,
    });
  });

  it('parses --project on every domain verb', () => {
    expect(parseEmailArgs(['domain', 'add', 'acme.com', '--project', 'my-app'])).toMatchObject({
      domainVerb: 'add',
      domain: 'acme.com',
      projectSlug: 'my-app',
    });
    expect(parseEmailArgs(['domain', 'list', '--project=my-app'])).toMatchObject({
      domainVerb: 'list',
      projectSlug: 'my-app',
    });
  });

  it('rejects --subdomain as an unknown option', () => {
    for (const args of [
      ['domain', 'add', 'acme.com', '--subdomain', 'mx'],
      ['domain', 'add', 'acme.com', '--subdomain=mail.acme.com'],
      ['usage', '--subdomain', 'mx'],
    ]) {
      expect(() => parseEmailArgs(args)).toThrow("email: Unknown option '--subdomain'.");
    }
  });

  it('errors on a missing or unknown domain verb', () => {
    expect(() => parseEmailArgs(['domain'])).toThrow(
      'email: Usage: void email domain <add|status|list|sync|rotate-secret|remove>.',
    );
    expect(() => parseEmailArgs(['domain', 'frobnicate', 'acme.com'])).toThrow(
      /Usage: void email domain/,
    );
  });

  it('errors when a domain verb is missing its domain', () => {
    for (const verb of ['add', 'status', 'sync', 'rotate-secret', 'remove']) {
      expect(() => parseEmailArgs(['domain', verb])).toThrow(
        `email: Usage: void email domain ${verb} <domain> [--project <name>].`,
      );
    }
  });

  it('errors when domain list receives a domain', () => {
    expect(() => parseEmailArgs(['domain', 'list', 'acme.com'])).toThrow(
      "email: Unexpected argument 'acme.com'.",
    );
  });

  it('errors on extra positionals', () => {
    expect(() => parseEmailArgs(['domain', 'add', 'a.com', 'b.com'])).toThrow(
      "email: Unexpected argument 'b.com'.",
    );
    expect(() => parseEmailArgs(['domain', 'status', 'a.com', 'b.com', 'c.com'])).toThrow(
      "email: Unexpected argument 'b.com'.",
    );
  });

  it('rejects --platform cloudflare on the domain group, accepts --platform void', () => {
    expect(() => parseEmailArgs(['domain', 'add', 'acme.com', '--platform', 'cloudflare'])).toThrow(
      'email: --platform cloudflare applies to `void email status` and `void email setup` only (`domain` is a Void platform command).',
    );
    expect(parseEmailArgs(['domain', 'list', '--platform', 'void'])).toMatchObject({
      domainVerb: 'list',
      platform: 'void',
    });
  });
});
