import { describe, expect, it } from 'vite-plus/test';
import { INSIGHT_REPORTS } from '../../src/cli/analytics-api-types.ts';
import { subcommandMenu } from '../../src/cli/cli-run.ts';
import { projectCommand } from '../../src/cli/commands/project.ts';
import { parseProjectArgs } from '../helpers/cli-args.ts';

const projectMenu = subcommandMenu(projectCommand);

describe('parseProjectArgs', () => {
  it('only defaults to deleting the linked project when the name is omitted', () => {
    expect(() => parseProjectArgs(['delete', '', '--force'])).toThrow(
      "project: [name] can't be empty. Usage: void project delete [name] [--force].",
    );
    expect(parseProjectArgs(['delete', '--force'])).toEqual({
      subcommand: 'delete',
      name: '',
      force: true,
    });
    expect(parseProjectArgs(['delete', 'demo', '-f'])).toMatchObject({ name: 'demo', force: true });
  });

  describe('token', () => {
    it('parses bounded credential creation and revocation', () => {
      expect(
        parseProjectArgs([
          'token',
          'create',
          '--project',
          'app',
          '--name',
          'github-actions',
          '--expires-in',
          '30',
          '--json',
        ]),
      ).toEqual({
        subcommand: 'token',
        action: 'create',
        credentialId: '',
        projectSlug: 'app',
        name: 'github-actions',
        expiresInDays: 30,
        json: true,
      });
      expect(parseProjectArgs(['token', 'revoke', 'credential-id'])).toMatchObject({
        subcommand: 'token',
        action: 'revoke',
        credentialId: 'credential-id',
      });
    });

    it('rejects missing actions, IDs, unbounded expiry, and options of other actions', () => {
      expect(() => parseProjectArgs(['token'])).toThrow('create|list|renew|revoke');
      expect(() => parseProjectArgs(['token', 'renew'])).toThrow(
        'project: Usage: void project token renew <credential-id> [--project <name>] [--expires-in <days>] [--json].',
      );
      expect(() => parseProjectArgs(['token', 'create', '--expires-in', '91'])).toThrow(
        'integer from 1 to 90',
      );
      expect(() => parseProjectArgs(['token', 'list', '--name', 'ci'])).toThrow(
        "project: Unknown option '--name'.",
      );
      expect(() => parseProjectArgs(['token', 'revoke', 'id', '--expires-in', '30'])).toThrow(
        "project: Unknown option '--expires-in'.",
      );
    });
  });

  describe('team', () => {
    it('asks for a team command', () => {
      expect(() => parseProjectArgs(['team'])).toThrow(
        'project: Usage: void project team <list|invite|invitations|role|remove|revoke|leave|pending|accept|decline>.',
      );
    });

    it('parses project-scoped team commands', () => {
      expect(parseProjectArgs(['team', 'list', '--project', 'my-app'])).toEqual({
        subcommand: 'team',
        action: 'list',
        projectSlug: 'my-app',
      });
      expect(
        parseProjectArgs(['team', 'invite', 'member@example.com', '--role', 'collaborator']),
      ).toEqual({
        subcommand: 'team',
        action: 'invite',
        email: 'member@example.com',
        role: 'collaborator',
        projectSlug: '',
      });
      expect(parseProjectArgs(['team', 'role', 'user_1', 'admin'])).toEqual({
        subcommand: 'team',
        action: 'role',
        userId: 'user_1',
        role: 'admin',
        projectSlug: '',
      });
      expect(parseProjectArgs(['team', 'remove', 'user_1'])).toEqual({
        subcommand: 'team',
        action: 'remove',
        userId: 'user_1',
        projectSlug: '',
      });
      expect(parseProjectArgs(['team', 'revoke', 'invite_1'])).toEqual({
        subcommand: 'team',
        action: 'revoke',
        invitationId: 'invite_1',
        projectSlug: '',
      });
    });

    it('parses invitation inbox commands without a project', () => {
      expect(parseProjectArgs(['team', 'pending'])).toEqual({
        subcommand: 'team',
        action: 'pending',
      });
      expect(parseProjectArgs(['team', 'accept', 'invite_1'])).toEqual({
        subcommand: 'team',
        action: 'accept',
        invitationId: 'invite_1',
      });
      expect(parseProjectArgs(['team', 'decline', 'invite_1'])).toEqual({
        subcommand: 'team',
        action: 'decline',
        invitationId: 'invite_1',
      });
    });

    it('requires a registered email input and valid roles', () => {
      for (const email of ['member', '@example.com', 'member@']) {
        expect(() => parseProjectArgs(['team', 'invite', email, '--role', 'reader'])).toThrow(
          'Invitee must be a registered email address',
        );
      }
      expect(() =>
        parseProjectArgs(['team', 'invite', 'member@example.com', '--role', 'owner']),
      ).toThrow('project: --role must be reader, collaborator, or admin.');
      expect(() => parseProjectArgs(['team', 'invite', 'member@example.com'])).toThrow(
        'project: Usage: void project team invite <email> --role <role> [--project <name>].',
      );
      expect(() => parseProjectArgs(['team', 'role', 'user_1', 'owner'])).toThrow(
        "Invalid role 'owner'",
      );
    });

    it('rejects project selection for invitation inbox commands', () => {
      expect(() => parseProjectArgs(['team', 'pending', '--project', 'my-app'])).toThrow(
        "project: Unknown option '--project'.",
      );
    });
  });

  describe('zero-trust', () => {
    it('parses every project operation', () => {
      for (const action of ['status', 'protect', 'public', 'reconcile'] as const) {
        expect(parseProjectArgs(['zero-trust', action, '--project', 'my-app'])).toEqual({
          subcommand: 'zero-trust',
          action,
          projectSlug: 'my-app',
          json: false,
        });
      }
      expect(
        parseProjectArgs(['zero-trust', 'bypass', '--reason', ' Down ', '--yes']),
      ).toMatchObject({
        action: 'bypass',
        reason: 'Down',
        yes: true,
      });
      expect(() => parseProjectArgs(['zero-trust', 'bypass'])).toThrow('A reason is required');
      expect(() => parseProjectArgs(['zero-trust', 'status', '--reason', 'x'])).toThrow(
        "project: Unknown option '--reason'.",
      );
    });

    it('rejects unknown operations and malformed project selection', () => {
      for (const action of [undefined, 'remove', 'enable', 'disable']) {
        expect(() => parseProjectArgs(['zero-trust', ...(action ? [action] : [])])).toThrow(
          'status|protect|public|bypass|reconcile',
        );
      }
      expect(() => parseProjectArgs(['zero-trust', 'status', '--project'])).toThrow(
        '--project requires a value',
      );
      expect(() =>
        parseProjectArgs(['zero-trust', 'status', '--project', 'one', '--project', 'two']),
      ).toThrow('project: --project can only be specified once.');
    });
  });

  describe('cancel', () => {
    it('parses cancel without a deployment id', () => {
      expect(parseProjectArgs(['cancel'])).toEqual({
        subcommand: 'cancel',
        deployId: '',
      });
    });

    it('parses cancel with a deployment id', () => {
      expect(parseProjectArgs(['cancel', 'dpl_123'])).toEqual({
        subcommand: 'cancel',
        deployId: 'dpl_123',
      });
    });

    it('errors on unexpected argument', () => {
      expect(() => parseProjectArgs(['cancel', 'dpl_123', 'extra'])).toThrow(
        "project: Unexpected argument 'extra'.",
      );
    });
  });

  describe('logs', () => {
    it('parses logs with no flags', () => {
      expect(parseProjectArgs(['logs'])).toEqual({
        subcommand: 'logs',
        filter: '',
        range: '1h',
        deployment: '',
        level: '',
      });
    });

    it('parses --filter, --range, --deployment, and --level together', () => {
      expect(
        parseProjectArgs([
          'logs',
          '--filter',
          'websocket',
          '--range',
          '30m',
          '--deployment',
          'dpl_abc',
          '--level',
          'error',
        ]),
      ).toEqual({
        subcommand: 'logs',
        filter: 'websocket',
        range: '30m',
        deployment: 'dpl_abc',
        level: 'error',
      });
    });

    it('accepts every documented level', () => {
      for (const v of ['error', 'warn', 'info', 'log', 'debug', 'all']) {
        const parsed = parseProjectArgs(['logs', '--level', v]);
        if (parsed.subcommand !== 'logs') {
          throw new Error('expected logs subcommand');
        }
        expect(parsed.level).toBe(v);
      }
    });

    it('rejects an invalid --level value', () => {
      expect(() => parseProjectArgs(['logs', '--level', 'fatal'])).toThrow(
        'project: --level must be error, warn, info, log, debug, or all.',
      );
    });

    it('rejects unknown flags', () => {
      expect(() => parseProjectArgs(['logs', '--bogus'])).toThrow(
        "project: Unknown option '--bogus'.",
      );
    });
  });

  describe('requests', () => {
    it('parses requests with no flags', () => {
      expect(parseProjectArgs(['requests'])).toEqual({
        subcommand: 'requests',
        status: '',
        range: '1h',
        limit: 200,
        json: false,
      });
    });

    it('parses --status and --range together', () => {
      expect(parseProjectArgs(['requests', '--status', '5xx', '--range', '30m'])).toEqual({
        subcommand: 'requests',
        status: '5xx',
        range: '30m',
        limit: 200,
        json: false,
      });
    });

    it('parses --limit and --json', () => {
      expect(parseProjectArgs(['requests', '--json', '--limit', '500', '--range', '1d'])).toEqual({
        subcommand: 'requests',
        status: '',
        range: '1d',
        limit: 500,
        json: true,
      });
      expect(parseProjectArgs(['requests', '--limit', '1'])).toMatchObject({ limit: 1 });
    });

    it.each(['0', '501', 'all', '2.5', '1e2'])('rejects --limit %o', (value) => {
      expect(() => parseProjectArgs(['requests', '--limit', value])).toThrow(
        `project: Invalid --limit '${value}'. Use a whole number from 1 to 500.`,
      );
    });

    it('accepts status classes, exact codes, and all', () => {
      for (const v of ['2xx', '4xx', '5xx', '500', '404', 'all']) {
        const parsed = parseProjectArgs(['requests', '--status', v]);
        if (parsed.subcommand !== 'requests') {
          throw new Error('expected requests subcommand');
        }
        expect(parsed.status).toBe(v);
      }
    });

    it('rejects an invalid --status value', () => {
      expect(() => parseProjectArgs(['requests', '--status', 'oops'])).toThrow(
        "project: Invalid --status 'oops'. Use a class like 5xx or an exact code like 500.",
      );
    });

    it('rejects exact codes outside the 100-599 HTTP range', () => {
      for (const v of ['000', '099', '600', '999']) {
        expect(() => parseProjectArgs(['requests', '--status', v])).toThrow(
          `project: Invalid --status '${v}'. Use a class like 5xx or an exact code like 500.`,
        );
      }
    });

    it('rejects unknown flags', () => {
      expect(() => parseProjectArgs(['requests', '--bogus'])).toThrow(
        "project: Unknown option '--bogus'.",
      );
    });
  });

  describe('purge-cache', () => {
    it('parses purge-cache', () => {
      expect(parseProjectArgs(['purge-cache'])).toEqual({
        subcommand: 'purge-cache',
        projectSlug: '',
      });
    });

    it('parses purge-cache with --project', () => {
      expect(parseProjectArgs(['purge-cache', '--project', 'my-app'])).toEqual({
        subcommand: 'purge-cache',
        projectSlug: 'my-app',
      });
    });

    it('errors on unexpected argument', () => {
      expect(() => parseProjectArgs(['purge-cache', 'extra'])).toThrow(
        "project: Unexpected argument 'extra'.",
      );
    });
  });

  describe('repeated options', () => {
    it('refuses a repeat where the last value would silently replace text or a choice', () => {
      for (const [args, flag] of [
        [['zero-trust', 'bypass', '--reason', 'a', '--reason', 'b'], 'reason'],
        [['zero-trust', 'bypass', '--reason', 'a', '--yes', '--yes'], 'yes'],
        [['zero-trust', 'status', '--json', '--json'], 'json'],
        [['team', 'invite', 'a@example.com', '--role', 'reader', '--role', 'admin'], 'role'],
        [['team', 'list', '--project', 'a', '--project', 'b'], 'project'],
        [['analytics', '--json', '--json'], 'json'],
        [['analytics', 'on', '--project', 'a', '--project', 'b'], 'project'],
        [
          ['security', 'resolve', 'F-1', '--reason', 'fixed', '--comment', 'x', '--comment', 'y'],
          'comment',
        ],
        [
          ['security', 'resolve', 'F-1', '--reason', 'fixed', '--reason', 'accepted-risk'],
          'reason',
        ],
        [['security', 'list', '--urgent', '--urgent'], 'urgent'],
      ] as const) {
        expect(() => parseProjectArgs(args)).toThrow(
          `project: --${flag} can only be specified once.`,
        );
      }
    });

    it('keeps the last --project for token and purge-cache, as before', () => {
      expect(
        parseProjectArgs(['token', 'list', '--project', 'one', '--project', 'two']),
      ).toMatchObject({ projectSlug: 'two' });
      expect(parseProjectArgs(['purge-cache', '--project', 'one', '--project', 'two'])).toEqual({
        subcommand: 'purge-cache',
        projectSlug: 'two',
      });
    });
  });

  describe('unknown-flag rejection', () => {
    // status/link/rollback/cancel previously captured a leading flag as the positional id.
    it('rejects an unknown flag for status instead of capturing it as the name', () => {
      expect(() => parseProjectArgs(['status', '--foo'])).toThrow(
        "project: Unknown option '--foo'.",
      );
    });

    it('rejects an unknown flag for link', () => {
      expect(() => parseProjectArgs(['link', '--foo'])).toThrow("project: Unknown option '--foo'.");
    });

    it('rejects an unknown flag for rollback', () => {
      expect(() => parseProjectArgs(['rollback', '--foo'])).toThrow(
        "project: Unknown option '--foo'.",
      );
    });

    it('accepts --platform cloudflare for rollback in either position', () => {
      expect(parseProjectArgs(['rollback', '--platform', 'cloudflare'])).toEqual({
        subcommand: 'rollback',
        deployId: '',
        platform: 'cloudflare',
      });
      expect(parseProjectArgs(['rollback', 'abc123', '--platform=cloudflare'])).toEqual({
        subcommand: 'rollback',
        deployId: 'abc123',
        platform: 'cloudflare',
      });
      expect(parseProjectArgs(['rollback', 'abc123'])).toEqual({
        subcommand: 'rollback',
        deployId: 'abc123',
      });
    });

    it('offers --platform as a rollback flag in the interactive list', () => {
      const rollback = projectMenu.find((entry) => entry.name === 'rollback');
      expect(rollback?.arg).toBe('[deployId]');
      expect(rollback?.flags).toEqual([
        expect.objectContaining({ name: '--platform', arg: '<cloudflare>' }),
      ]);
      // The prompt passes the id and each flag value as separate argv items.
      expect(parseProjectArgs(['rollback', 'abc123', '--platform', 'cloudflare'])).toEqual({
        subcommand: 'rollback',
        deployId: 'abc123',
        platform: 'cloudflare',
      });
    });

    it('rejects rollback --platform other than cloudflare, or without a value', () => {
      expect(() => parseProjectArgs(['rollback', '--platform=void'])).toThrow(
        'project: --platform must be cloudflare.',
      );
      for (const args of [['--platform='], ['--platform']]) {
        expect(() => parseProjectArgs(['rollback', ...args])).toThrow(
          'project: --platform requires a value.',
        );
      }
    });

    it('rejects --platform for cancel', () => {
      expect(() => parseProjectArgs(['cancel', '--platform', 'cloudflare'])).toThrow(
        "project: Unknown option '--platform'.",
      );
    });

    it('rejects an unknown flag for cancel', () => {
      expect(() => parseProjectArgs(['cancel', '--foo'])).toThrow(
        "project: Unknown option '--foo'.",
      );
    });

    it('still accepts a valid positional id', () => {
      expect(parseProjectArgs(['status', 'my-app'])).toEqual({
        subcommand: 'status',
        name: 'my-app',
      });
    });
  });
});

describe('security', () => {
  it('parses an action and refuses a resolve without a comment', () => {
    expect(
      parseProjectArgs([
        'security',
        'resolve',
        'F-12,13',
        '--reason',
        'false-positive',
        '--comment',
        'ok',
      ]),
    ).toMatchObject({ ids: ['F-12', 'F-13'], reason: 'false_positive', comment: 'ok' });
    expect(() => parseProjectArgs(['security', 'resolve', 'F-1', '--reason', 'fixed'])).toThrow(
      'comment is required',
    );
  });

  it('tells a missing --reason from an unknown one', () => {
    expect(() => parseProjectArgs(['security', 'resolve', 'F-1', '--comment', 'x'])).toThrow(
      'project: --reason is required: fixed, false-positive or accepted-risk.',
    );
    expect(() =>
      parseProjectArgs(['security', 'resolve', 'F-1', '--reason', 'bogus', '--comment', 'x']),
    ).toThrow('project: --reason must be fixed, false-positive, or accepted-risk.');
  });

  it("accepts only each action's own options", () => {
    expect(() => parseProjectArgs(['security', 'status', '--off'])).toThrow(
      "project: Unknown option '--off'.",
    );
    expect(() => parseProjectArgs(['security', 'list', '--state', 'bad'])).toThrow(
      'project: --state must be open, resolved, or all.',
    );
    expect(() => parseProjectArgs(['security'])).toThrow(
      'project: Usage: void project security <status|list|show|comment|resolve|reopen|severity|scans|scan|check|model|budget|open>.',
    );
  });

  it('takes free text that starts with a dash', () => {
    expect(parseProjectArgs(['security', 'comment', 'F-4', '- fixed'])).toMatchObject({
      action: 'comment',
      id: 'F-4',
      text: '- fixed',
    });
    expect(
      parseProjectArgs(['security', 'reopen', 'F-4', '--comment', '- not fixed']),
    ).toMatchObject({ action: 'reopen', comment: '- not fixed' });
    expect(
      parseProjectArgs(['zero-trust', 'bypass', '--reason', '-scanner down', '--yes']),
    ).toMatchObject({ reason: '-scanner down' });
    expect(parseProjectArgs(['security', 'comment', 'F-4', '--', '-1 was wrong'])).toMatchObject({
      action: 'comment',
      id: 'F-4',
      text: '-1 was wrong',
    });
    expect(parseProjectArgs(['security', 'reopen', 'F-4', '--comment=-1 was wrong'])).toMatchObject(
      { action: 'reopen', comment: '-1 was wrong' },
    );
  });

  it.each(['', ' '])('shows the comment command in its own form when the text is %j', (text) => {
    expect(() => parseProjectArgs(['security', 'comment', 'F-4', text])).toThrow(
      'project: A comment is required. Say why, for example: void project security comment F-4 "Checked with the team"',
    );
  });
});

describe('parseProjectArgs preview', () => {
  it('asks for a preview command', () => {
    expect(() => parseProjectArgs(['preview'])).toThrow(
      'project: Usage: void project preview <delete>.',
    );
  });

  it('parses preview delete with an optional platform', () => {
    expect(parseProjectArgs(['preview', 'delete', 'pr-64'])).toEqual({
      subcommand: 'preview',
      action: 'delete',
      name: 'pr-64',
    });
    expect(parseProjectArgs(['preview', '--platform=cloudflare', 'delete', 'pr-64'])).toEqual({
      subcommand: 'preview',
      action: 'delete',
      name: 'pr-64',
      platform: 'cloudflare',
    });
  });

  it.each([
    [
      ['preview', 'delete'],
      'project: Usage: void project preview delete <name> [--platform <cloudflare>].',
    ],
    [['preview', 'delete', '-x'], "project: Unknown option '-x'."],
    [['preview', 'delete', 'pr-64', 'pr-65'], "project: Unexpected argument 'pr-65'."],
    [['preview', 'list'], 'project: Usage: void project preview <delete>.'],
    [['preview', 'delete pr-64'], 'project: Usage: void project preview <delete>.'],
    [
      ['preview', 'delete', 'pr-64', '--platform', 'void'],
      'project: --platform must be cloudflare.',
    ],
  ])('refuses %j', (args, message) => {
    expect(() => parseProjectArgs(args)).toThrow(message);
  });
});

describe('parseProjectArgs analytics', () => {
  it('reads the last 7 days by default and leaves traffic to the platform', () => {
    expect(parseProjectArgs(['analytics'])).toEqual({
      subcommand: 'analytics',
      action: 'show',
      projectSlug: '',
      range: '7d',
      host: '',
      path: '',
      traffic: null,
      by: [],
      limit: 100,
      report: null,
      json: false,
    });
  });

  it('parses every read flag', () => {
    expect(
      parseProjectArgs([
        'analytics',
        '--range',
        '90d',
        '--host',
        'shop.example.com',
        '--path',
        '/blog/hello',
        '--traffic',
        'bots',
        '--project',
        'shop',
        '--by',
        'path,ua',
        '--limit',
        '25',
        '--json',
      ]),
    ).toEqual({
      subcommand: 'analytics',
      action: 'show',
      projectSlug: 'shop',
      range: '90d',
      host: 'shop.example.com',
      path: '/blog/hello',
      traffic: 'bots',
      by: ['path', 'userAgent'],
      limit: 25,
      report: null,
      json: true,
    });
  });

  it('reads --report with the range, host and traffic filters', () => {
    expect(
      parseProjectArgs('analytics --report bots --range 30d --host docs.example.com'.split(' ')),
    ).toMatchObject({
      action: 'show',
      report: 'bots',
      range: '30d',
      host: 'docs.example.com',
      traffic: null,
    });
    expect(parseProjectArgs('analytics --report errors --traffic all'.split(' '))).toMatchObject({
      report: 'errors',
      traffic: 'all',
    });
  });

  it.each([
    [
      'analytics --report visitors',
      'project: --report must be traffic, pages, sources, audience, bots, errors, performance, deploys, or people.',
    ],
    ['analytics --report pages --by path', '--report and --by cannot be used together.'],
    ['analytics --report pages --path /blog/hello', '--path is not used with --report.'],
    ['analytics off --report pages', "project: Unknown option '--report'."],
  ])('rejects %s', (line, message) => {
    expect(() => parseProjectArgs(line.split(' '))).toThrow(message);
  });

  it.each([
    ['path', ['path']],
    ['ua', ['userAgent']],
    ['path,ua', ['path', 'userAgent']],
    ['ua,path', ['path', 'userAgent']],
  ])('reads --by %s as API columns, path first', (value, by) => {
    expect(parseProjectArgs(['analytics', '--by', value])).toMatchObject({ by, limit: 100 });
  });

  it.each(['userAgent', 'path,path', 'path,ua,ua', '', ',', 'referrer', 'PATH'])(
    'rejects --by %o',
    (value) => {
      expect(() => parseProjectArgs(['analytics', '--by', value])).toThrow(
        value === ''
          ? '--by requires a value'
          : `Invalid --by '${value}'. Use path, ua, or path,ua.`,
      );
    },
  );

  it.each(['0', '1001', '-1', '1.5', '1e2', '10x', ' 5', '10000'])(
    'rejects --limit %o',
    (value) => {
      expect(() => parseProjectArgs(['analytics', '--by', 'path', '--limit', value])).toThrow(
        `Invalid --limit '${value}'. Use a whole number from 1 to 1000.`,
      );
    },
  );

  it('accepts --limit 1 and 1000, only with --by, and not with on/off', () => {
    expect(parseProjectArgs(['analytics', '--by', 'ua', '--limit', '1'])).toMatchObject({
      limit: 1,
    });
    expect(parseProjectArgs(['analytics', '--limit', '1000', '--by', 'ua'])).toMatchObject({
      limit: 1000,
    });
    expect(() => parseProjectArgs(['analytics', '--limit', '10'])).toThrow(
      '--limit is used only with --by.',
    );
    expect(() => parseProjectArgs(['analytics', 'on', '--by', 'path'])).toThrow(
      "project: Unknown option '--by'.",
    );
  });

  it.each(['on', 'off'] as const)('parses analytics %s', (action) => {
    expect(parseProjectArgs(['analytics', action])).toEqual({
      subcommand: 'analytics',
      action,
      projectSlug: '',
      json: false,
    });
    expect(parseProjectArgs(['analytics', '--json', action, '--project', 'shop'])).toEqual({
      subcommand: 'analytics',
      action,
      projectSlug: 'shop',
      json: true,
    });
  });

  it.each(['1h', '365d', '7D'])('rejects --range %o', (range) => {
    expect(() => parseProjectArgs(['analytics', '--range', range])).toThrow(
      'project: --range must be 24h, 7d, 30d, or 90d.',
    );
  });

  it('rejects a bad --traffic and a --path without a leading slash', () => {
    expect(() => parseProjectArgs(['analytics', '--traffic', 'robots'])).toThrow(
      'project: --traffic must be human, bots, or all.',
    );
    expect(() => parseProjectArgs(['analytics', '--path', 'blog'])).toThrow(
      'A path starts with "/"',
    );
  });

  it('rejects read filters on on/off, unknown words, duplicates, and missing values', () => {
    expect(() => parseProjectArgs(['analytics', 'off', '--range', '7d'])).toThrow(
      "project: Unknown option '--range'.",
    );
    expect(() => parseProjectArgs(['analytics', 'on', 'off'])).toThrow(
      "project: Unexpected argument 'off'.",
    );
    expect(() => parseProjectArgs(['analytics', 'show'])).toThrow(
      'project: Usage: void project analytics <on|off|people>.',
    );
    expect(() => parseProjectArgs(['analytics', '--range', '7d', '--range', '30d'])).toThrow(
      'project: --range can only be specified once.',
    );
    expect(() => parseProjectArgs(['analytics', '--range'])).toThrow('--range requires a value');
    expect(() => parseProjectArgs(['analytics', '--host', '--json'])).toThrow(
      '--host requires a value',
    );
    expect(() => parseProjectArgs(['analytics', '--since=1d'])).toThrow(
      "project: Unknown option '--since'.",
    );
    // An unknown option is reported before its value can read as a command name.
    expect(() => parseProjectArgs(['analytics', '--since', '1d'])).toThrow(
      "project: Unknown option '--since'.",
    );
  });

  it.each([
    ['on', 'people-on'],
    ['off', 'people-off'],
  ] as const)('parses analytics people %s', (word, action) => {
    expect(parseProjectArgs(['analytics', 'people', word])).toEqual({
      subcommand: 'analytics',
      action,
      projectSlug: '',
      json: false,
    });
    expect(parseProjectArgs(['analytics', '--json', 'people', '--project', 'shop', word])).toEqual({
      subcommand: 'analytics',
      action,
      projectSlug: 'shop',
      json: true,
    });
  });

  it.each([
    ['analytics people on --report people', "project: Unknown option '--report'."],
    ['analytics people off --range 30d', "project: Unknown option '--range'."],
    ['analytics people on --host shop.example.com', "project: Unknown option '--host'."],
    ['analytics people off --by path', "project: Unknown option '--by'."],
    ['analytics people', 'project: Usage: void project analytics people <on|off>.'],
    ['analytics people --json', 'project: Usage: void project analytics people <on|off>.'],
  ])('rejects %s', (line, message) => {
    expect(() => parseProjectArgs(line.split(' '))).toThrow(message);
  });

  it('takes people only before its on|off, once', () => {
    expect(parseProjectArgs(['analytics', 'people', 'on'])).toMatchObject({ action: 'people-on' });
    for (const [line, message] of [
      ['analytics on people', "project: Unexpected argument 'people'."],
      ['analytics people people on', 'project: Usage: void project analytics people <on|off>.'],
      ['analytics people on off', "project: Unexpected argument 'off'."],
      ['analytics people show', 'project: Usage: void project analytics people <on|off>.'],
    ]) {
      expect(() => parseProjectArgs(line.split(' '))).toThrow(message);
    }
  });

  it('names people in the analytics usage line', () => {
    expect(() => parseProjectArgs(['analytics', 'show'])).toThrow(
      'project: Usage: void project analytics <on|off|people>.',
    );
  });

  it('is offered in the interactive project list with its on/off hint', () => {
    const entry = projectMenu.find((item) => item.name === 'analytics');
    expect(entry).toMatchObject({ hint: 'on | off | people on|off' });
    expect(() => parseProjectArgs(['nope'])).toThrow('logs|analytics|reports|requests');
  });

  it('offers every Insights report to --report', () => {
    const report = projectCommand.subcommands?.analytics.options?.report;
    expect(report?.choices).toEqual(INSIGHT_REPORTS);
  });
});
