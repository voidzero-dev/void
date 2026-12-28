import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vite-plus/test';
import { printCliError } from '../../src/cli/cli-run.ts';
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
  oldSubdomains: '*.previews.example.app',
  subdomains: false,
  active: false,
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

/** A platform that answers `answers` by path. `https` is what the domain itself answers, if anything. */
function servePlatform(
  answers: Record<string, (body: Record<string, unknown>) => Response>,
  https: (() => Response) | null = () =>
    Response.json({ installationId: 'installation-1', hostname: DOMAIN }),
): void {
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== 'api.test') {
      requests.push(`https ${url.hostname.replace(/^x[0-9a-z]+\./, '<name>.')}${url.pathname}`);
      if (!https) {
        throw new TypeError('fetch failed');
      }
      return https();
    }
    const path = url.pathname.replace('/operator/v1', '');
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const result = body.response ?? (body.unreadable ? 'unreadable' : undefined);
    requests.push(
      `${path}${body.dryRun ? ' (plan)' : ''}${result ? ` ${JSON.stringify(result)}` : ''}`,
    );
    return (
      answers[path]?.(body) ??
      Response.json(
        { error: 'not_found', message: 'Unknown operator API endpoint.' },
        { status: 404 },
      )
    );
  });
}

/** The command only asks for a confirmation in a terminal. */
function useTerminal(): void {
  for (const stream of [process.stdin, process.stderr]) {
    const original = Object.getOwnPropertyDescriptor(stream, 'isTTY');
    Object.defineProperty(stream, 'isTTY', { configurable: true, value: true });
    onTestFinished(() => {
      if (original) {
        Object.defineProperty(stream, 'isTTY', original);
      } else {
        delete (stream as { isTTY?: boolean }).isTTY;
      }
    });
  }
}

const run = (...args: Array<string>) => runOperatorCommand(parseOperatorArgs(['domain', ...args]));
const printed = () =>
  stripVTControlCharacters(output)
    .replaceAll(/[│┌└├╭╮╰╯─]/g, ' ')
    .replaceAll(/\s+/g, ' ');

function setupSteps(...steps: Array<'dns' | 'https' | 'done'>) {
  return () =>
    Response.json({ setup: { step: steps.shift(), error: null, oldSubdomainsServed: true } });
}

describe('void platform domain add', () => {
  it('only shows the plan with --plan', async () => {
    servePlatform({
      '/projects/previews/domain': () => Response.json({ ...PLAN, subdomains: true }),
    });

    await run('add', DOMAIN, '--project', 'previews', '--plan');

    expect(requests).toEqual(['/projects/previews/domain (plan)']);
    expect(printed()).toContain('Project previews (public)');
    expect(printed()).toContain(`Hostnames ${DOMAIN} *.${DOMAIN}`);
    expect(printed()).toContain(`Redirects *.previews.example.app → *.${DOMAIN}`);
    expect(printed()).toContain(`create Workers route *.${DOMAIN}/*`);
  });

  describe('an app that reads the subdomain from the hostname', () => {
    const PREPARATION =
      'If the app reads the subdomain from the hostname, first deploy a version that accepts both `.previews.example.app` and `.example-previews.dev`.';
    const redirected = { ...PLAN, subdomains: true };

    it('is named before the confirmation', async () => {
      useTerminal();
      const asked = vi
        .spyOn(await import('../../src/cli/interactive-prompts.ts'), 'confirm')
        .mockImplementation(async () => {
          output += '<confirmation>';
          return false;
        });
      servePlatform({ '/projects/previews/domain': () => Response.json(redirected) });

      await run('add', DOMAIN, '--project', 'previews');

      expect(asked).toHaveBeenCalledOnce();
      expect(printed().split('<confirmation>')[0]).toContain(PREPARATION);
      expect(requests).toEqual(['/projects/previews/domain (plan)']);
    });

    it('is named with --plan and with --json', async () => {
      servePlatform({
        '/projects/previews/domain': () => Response.json(redirected),
        [`/project-domains/${DOMAIN}/continue`]: setupSteps('dns', 'https', 'done'),
      });
      const add = (...flags: Array<string>) =>
        run('add', DOMAIN, '--project', 'previews', ...flags);

      await add('--plan');
      expect(printed()).toContain(PREPARATION);

      output = '';
      await add('--plan', '--json');
      expect(JSON.parse(output)).toMatchObject({ dryRun: true, preparation: PREPARATION });

      output = '';
      await add('--yes', '--json');
      expect(JSON.parse(output)).toMatchObject({ dryRun: false, preparation: PREPARATION });
    });

    it.each([
      ['the project has no old subdomains', { ...redirected, oldSubdomains: null }],
      ['subdomains are disabled', PLAN],
      ['the old subdomains are already redirected', { ...redirected, active: true }],
    ])("isn't named if %s", async (_name, plan) => {
      servePlatform({ '/projects/previews/domain': () => Response.json(plan) });

      await run('add', DOMAIN, '--project', 'previews', '--plan');
      expect(printed()).not.toContain('first deploy');

      output = '';
      await run('add', DOMAIN, '--project', 'previews', '--plan', '--json');
      expect(JSON.parse(output)).toMatchObject({ preparation: null });
    });
  });

  it("doesn't report success if the setup started again during the HTTPS check", async () => {
    const plan = { ...PLAN, subdomains: true };
    servePlatform({
      '/projects/previews/domain': () => Response.json(plan),
      [`/project-domains/${DOMAIN}/continue`]: setupSteps(
        ...(['dns', 'https', 'dns', 'dns', 'https', 'dns'] as const),
      ),
    });

    await run('add', DOMAIN, '--project', 'previews', '--yes');
    expect(printed()).toContain(
      'The setup started again while this command ran. The old subdomains keep working until then. Run the same command again to finish.',
    );
    expect(printed()).not.toContain('HTTPS check');

    output = '';
    await run('add', DOMAIN, '--project', 'previews', '--yes', '--json');
    expect(JSON.parse(output)).toMatchObject({
      active: false,
      waiting: 'The setup started again while this command ran.',
    });
  });

  it('runs one step after the other, then hands on what the domain says over HTTPS', async () => {
    servePlatform({
      '/projects/previews/domain': () => Response.json(PLAN),
      [`/project-domains/${DOMAIN}/continue`]: setupSteps('dns', 'https', 'done'),
    });

    await run('add', DOMAIN, '--project', 'previews', '--yes');

    expect(requests).toEqual([
      '/projects/previews/domain (plan)',
      '/projects/previews/domain',
      `/project-domains/${DOMAIN}/continue`,
      `/project-domains/${DOMAIN}/continue`,
      `https ${DOMAIN}/__void/domain-check`,
      `https <name>.${DOMAIN}/__void/domain-check`,
      `/project-domains/${DOMAIN}/continue ${JSON.stringify({ installationId: 'installation-1', hostname: DOMAIN })}`,
    ]);
    expect(printed()).toMatch(
      /Cloudflare Access and routing .*DNS records and Workers routes .*HTTPS check for example-previews\.dev/,
    );
    expect(printed()).toContain(
      'Subdomains are disabled. To enable them, set routing.subdomains in void.config.ts and deploy the project.',
    );
  });

  it('says that a domain is already active instead of checking it again', async () => {
    servePlatform({
      '/projects/previews/domain': () => Response.json({ ...PLAN, subdomains: true, active: true }),
      [`/project-domains/${DOMAIN}/continue`]: setupSteps('dns', 'done'),
    });

    await run('add', DOMAIN, '--project', 'previews', '--yes');

    expect(requests).toHaveLength(4);
    expect(printed()).toContain(`${DOMAIN} is already active`);
    expect(printed()).not.toContain('HTTPS');
    expect(printed()).toContain('Subdomains are enabled. The old subdomains are redirected.');
  });

  it.each([
    ['a sign-in', () => Response.redirect('https://team.cloudflareaccess.com/login')],
    ['another server', () => new Response('<h1>Parked</h1>')],
  ])('leaves %s for the platform to judge', async (_name, https) => {
    const steps = setupSteps('dns', 'https');
    servePlatform(
      {
        '/projects/previews/domain': () => Response.json({ ...PLAN, subdomains: true }),
        [`/project-domains/${DOMAIN}/continue`]: ({ unreadable }) =>
          unreadable
            ? Response.json(
                {
                  error: 'https_check_failed',
                  message: `${DOMAIN} responds over HTTPS, but the response isn't from this Void platform.`,
                },
                { status: 409 },
              )
            : steps(),
      },
      https,
    );

    await run('add', DOMAIN, '--project', 'previews', '--yes');

    expect(requests.at(-1)).toBe(`/project-domains/${DOMAIN}/continue "unreadable"`);
    expect(printed()).toContain(
      `${DOMAIN} responds over HTTPS, but the response isn't from this Void platform. The old subdomains keep working until then. Run the same command again to finish.`,
    );
    expect(printed()).not.toContain('HTTPS check');
  });

  it('says to come back while Cloudflare issues the certificate', async () => {
    servePlatform(
      {
        '/projects/previews/domain': () => Response.json(PLAN),
        [`/project-domains/${DOMAIN}/continue`]: setupSteps('dns', 'https'),
      },
      null,
    );

    await run('add', DOMAIN, '--project', 'previews', '--yes');

    expect(printed()).toContain(
      'Cloudflare is still issuing the certificate. This can take up to 24 hours for a new domain. The old subdomains keep working until then. Run the same command again to finish.',
    );
    expect(printed()).not.toContain('HTTPS check');
  });

  it('lists the conflicting records once', async () => {
    servePlatform({
      '/projects/previews/domain': () =>
        Response.json(
          {
            error: 'domain_has_records',
            message: `${DOMAIN} is already in use.`,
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

    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      output += String(chunk);
      return true;
    });
    const refused = (...flags: Array<string>) =>
      run('add', DOMAIN, '--project', 'previews', '--yes', ...flags).catch(
        (error: unknown) => error,
      );

    await printCliError(await refused(), false);
    expect(printed()).toContain(
      'example-previews.dev is already in use. A example-previews.dev 192.0.2.10 Worker docs.example-previews.dev docs',
    );
    expect(output.split('192.0.2.10')).toHaveLength(2);

    output = '';
    await printCliError(await refused('--json'), true);
    expect(JSON.parse(output)).toMatchObject({
      message: 'example-previews.dev is already in use.',
      details: { conflicts: [{ target: '192.0.2.10' }, { target: 'docs' }] },
    });
    expect(new Set(requests)).toEqual(new Set(['/projects/previews/domain (plan)']));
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
          oldSubdomains: '*.previews.example.app',
          oldSubdomainsServed: false,
          deleted: { routes: 2, records: 2 },
          unfinished: [],
        }),
    });

    await run('remove', DOMAIN, '--yes');

    expect(requests).toEqual([`${path} (plan)`, path]);
    for (const line of [
      'previews will no longer be served on example-previews.dev and *.example-previews.dev.',
      'previews is no longer served on example-previews.dev',
      'Domain removed from Cloudflare Access',
      '2 Workers routes and 2 DNS records deleted',
      'If you no longer need the subdomains *.previews.example.app, delete their certificate in Cloudflare.',
    ]) {
      expect(printed()).toContain(line);
    }
  });

  it('says what the platform still has to finish', async () => {
    servePlatform({
      [path]: () =>
        Response.json({
          removedFrom: { slug: 'previews' },
          oldSubdomains: null,
          oldSubdomainsServed: false,
          deleted: null,
          unfinished: [
            'Access: Cloudflare did not answer',
            'DNS records and Workers routes: refused',
          ],
        }),
    });

    await run('remove', DOMAIN, '--yes');

    expect(printed()).not.toContain('Domain removed from Cloudflare Access');
    expect(printed()).toContain('Access: Cloudflare did not answer The platform tries this again');
    expect(printed()).toContain(
      'DNS records and Workers routes: refused The platform tries this again',
    );
  });
});

describe('void domain with a separate project domain', () => {
  it('lists it as managed by an administrator', async () => {
    vi.stubGlobal(
      'fetch',
      withPlatformDiscovery(async (input: string | URL | Request) => {
        const { pathname } = new URL(input instanceof Request ? input.url : input);
        return pathname.endsWith('/domains')
          ? Response.json([
              { id: 'dom_1', hostname: DOMAIN, status: 'active', project_domain: true },
              { id: 'dom_2', hostname: 'www.example.com', status: 'pending' },
            ])
          : Response.json([{ id: 'proj_1', slug: 'previews', role: 'owner', status: 'active' }]);
      }),
    );

    await runDomainCommand(directory, { subcommand: 'list', projectSlug: 'previews' });

    expect(printed()).toContain(
      `${DOMAIN} active including *.${DOMAIN} managed by a platform administrator www.example.com pending`,
    );
  });
});
