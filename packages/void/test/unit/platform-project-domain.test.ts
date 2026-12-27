import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { runDomainCommand } from '../../src/cli/domain.ts';
import { runOperatorCommand } from '../../src/cli/operator-cmd.ts';
import { savePlatformConnection } from '../../src/cli/platform-registry.ts';
import { parseOperatorArgs } from '../helpers/cli-args.ts';
import { withPlatformDiscovery } from '../helpers/platform-discovery.ts';

vi.mock('../../src/cli/keyring.ts', () => ({
  readKeyringPassword: () => null,
  writeKeyringPassword: () => true,
  deleteKeyringPassword: () => {},
}));

const DOMAIN = 'example-previews.dev';
const PLAN = {
  dryRun: true,
  action: 'project-domains.add',
  target: { projectId: 'proj_1', hostname: DOMAIN },
  project: { id: 'proj_1', slug: 'previews', protected: false },
  hostname: DOMAIN,
  forwards: '*.previews.example.app',
  names: false,
  creates: [
    { kind: 'dns-record', name: DOMAIN },
    { kind: 'dns-record', name: `*.${DOMAIN}` },
    { kind: 'route', name: `${DOMAIN}/*` },
    { kind: 'route', name: `*.${DOMAIN}/*` },
  ],
};

let directory: string;
let output: string;
let requests: Array<string>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'void-project-domain-'));
  output = '';
  requests = [];
  vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', directory);
  vi.stubEnv('VOID_API_URL', 'https://api.test');
  vi.stubEnv('VOID_OPERATOR_TOKEN', 'operator');
  vi.stubEnv('VOID_TOKEN', 'token');
  savePlatformConnection({
    accountId: null,
    apiUrl: 'https://api.test',
    applicationDomain: 'example.app',
    displayName: 'Test platform',
    installationId: null,
    kind: 'connected',
    proxyUrl: null,
  });
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
    output += `${String(line)}\n`;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(directory, { recursive: true, force: true });
});

/** A platform that answers `answers` by path. The domain itself answers unless `https` is false. */
function servePlatform(
  answers: Record<string, (body: Record<string, unknown>) => Response>,
  { https = true } = {},
): void {
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== 'api.test') {
      requests.push(`https ${url.hostname.replace(/^x[0-9a-f]+\./, '<name>.')}`);
      if (!https) {
        throw new TypeError('fetch failed');
      }
      return new Response('sign in', { status: 403 });
    }
    const path = url.pathname.replace('/operator/v1', '');
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    requests.push(`${path}${body.dryRun ? ' (plan)' : ''}`);
    return (
      answers[path]?.(body) ??
      Response.json(
        { error: 'not_found', message: 'Unknown operator API endpoint.' },
        { status: 404 },
      )
    );
  });
}

const run = (...args: Array<string>) => runOperatorCommand(parseOperatorArgs(['domain', ...args]));
const printed = () =>
  stripVTControlCharacters(output)
    .replaceAll(/[│┌└├╭╮╰╯─]/g, ' ')
    .replaceAll(/\s+/g, ' ');

function setupSteps(...steps: Array<'dns' | 'done'>) {
  return () => Response.json({ setup: { step: steps.shift(), error: null } });
}

describe('void platform domain add', () => {
  it('only shows the plan with --plan', async () => {
    servePlatform({ '/projects/previews/domain': () => Response.json(PLAN) });

    await run('add', DOMAIN, '--project', 'previews', '--plan');

    expect(requests).toEqual(['/projects/previews/domain (plan)']);
    expect(printed()).toContain('Project previews (public)');
    expect(printed()).toContain(`Answers ${DOMAIN} *.${DOMAIN}`);
    expect(printed()).toContain('Forwards *.previews.example.app');
    expect(printed()).toContain(`create route *.${DOMAIN}/*`);
  });

  it('runs one step after the other, then checks HTTPS from here', async () => {
    servePlatform({
      '/projects/previews/domain': () => Response.json(PLAN),
      [`/project-domains/${DOMAIN}/continue`]: setupSteps('dns', 'done'),
    });

    await run('add', DOMAIN, '--project', 'previews', '--yes');

    expect(requests).toEqual([
      '/projects/previews/domain (plan)',
      '/projects/previews/domain',
      `/project-domains/${DOMAIN}/continue`,
      `/project-domains/${DOMAIN}/continue`,
      `https ${DOMAIN}`,
      `https <name>.${DOMAIN}`,
    ]);
    expect(printed()).toMatch(
      /Access and routing .*DNS and routes .*HTTPS answers at example-previews\.dev/,
    );
    expect(printed()).toContain('Names open with the next deploy that has routing.subdomains.');
  });

  it('says to come back while Cloudflare issues the certificate', async () => {
    servePlatform(
      {
        '/projects/previews/domain': () => Response.json(PLAN),
        [`/project-domains/${DOMAIN}/continue`]: setupSteps('dns', 'done'),
      },
      { https: false },
    );

    await run('add', DOMAIN, '--project', 'previews', '--yes');

    expect(printed()).toContain('Cloudflare is still issuing the certificate.');
    expect(printed()).not.toContain('HTTPS answers');
  });

  it('lists what stands in the way', async () => {
    servePlatform({
      '/projects/previews/domain': () =>
        Response.json(
          {
            error: 'domain_has_records',
            message: `${DOMAIN} is in use.`,
            details: {
              conflicts: [
                { type: 'A', name: DOMAIN, target: '192.0.2.10' },
                { type: 'Worker', name: `docs.${DOMAIN}`, target: 'docs' },
              ],
            },
          },
          { status: 409 },
        ),
    });

    await expect(run('add', DOMAIN, '--project', 'previews', '--yes')).rejects.toThrow(
      [
        'example-previews.dev is in use.',
        '  A       example-previews.dev       192.0.2.10',
        '  Worker  docs.example-previews.dev  docs',
      ].join('\n'),
    );
    expect(requests).toEqual(['/projects/previews/domain (plan)']);
  });

  it('names the upgrade on a platform that predates it', async () => {
    servePlatform({});

    await expect(run('add', DOMAIN, '--project', 'previews', '--yes')).rejects.toThrow(
      'Upgrade it with `void platform upgrade`. Nothing changed.',
    );
    expect(requests).toEqual(['/projects/previews/domain (plan)']);
  });

  it('needs a project', async () => {
    servePlatform({});

    await expect(run('add', DOMAIN, '--yes')).rejects.toThrow('--project <name>');
    expect(requests).toEqual([]);
  });
});

describe('void platform domain remove', () => {
  const path = `/project-domains/${DOMAIN}/remove`;

  it('says what closed and which certificate to delete', async () => {
    servePlatform({
      [path]: () =>
        Response.json({
          removedFrom: { slug: 'previews' },
          forwards: '*.previews.example.app',
          deleted: { routes: 2, records: 2 },
          unfinished: [],
        }),
    });

    await run('remove', DOMAIN, '--yes');

    expect(requests).toEqual([`${path} (plan)`, path]);
    for (const line of [
      'previews stopped answering',
      'Access: domain and names removed',
      '2 routes and 2 DNS records deleted',
      "Delete the certificate for *.previews.example.app if you won't use them again.",
    ]) {
      expect(printed()).toContain(line);
    }
  });

  it('says what the platform still has to finish', async () => {
    servePlatform({
      [path]: () =>
        Response.json({
          removedFrom: { slug: 'previews' },
          forwards: null,
          deleted: null,
          unfinished: ['Access: Cloudflare did not answer', 'DNS and routes: refused'],
        }),
    });

    await run('remove', DOMAIN, '--yes');

    expect(printed()).not.toContain('Access: domain and names removed');
    expect(printed()).toContain('Access: Cloudflare did not answer The platform tries this again');
    expect(printed()).toContain('DNS and routes: refused The platform tries this again');
  });
});

describe('void domain with a domain of the project’s own', () => {
  it('lists it as managed by an administrator', async () => {
    vi.stubGlobal(
      'fetch',
      withPlatformDiscovery(async (input: string | URL | Request) => {
        const { pathname } = new URL(input instanceof Request ? input.url : input);
        return pathname.endsWith('/domains')
          ? Response.json([
              { id: 'dom_1', hostname: DOMAIN, status: 'active', zone_id: 'a'.repeat(32) },
              { id: 'dom_2', hostname: 'www.example.com', status: 'pending', zone_id: null },
            ])
          : Response.json([{ id: 'proj_1', slug: 'previews', role: 'owner', status: 'active' }]);
      }),
    );

    await runDomainCommand(directory, { subcommand: 'list', projectSlug: 'previews' });

    expect(printed()).toContain(
      `${DOMAIN} active and every name one level below it managed by a platform administrator www.example.com pending`,
    );
  });
});
