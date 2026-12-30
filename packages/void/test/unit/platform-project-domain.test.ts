import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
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
/** What the platform returns before the domain is assigned, and what the command has to send back. */
const STATE = {
  project: 'proj_1',
  assignment: null,
  protected: false,
  subdomains: false,
  oldSubdomainsServed: false,
};
const ASSIGNED = { ...STATE, assignment: 'dom_1' };
const PLAN = {
  dryRun: true,
  action: 'project-domains.add',
  target: { projectId: 'proj_1', hostname: DOMAIN },
  project: { id: 'proj_1', slug: 'previews' },
  hostname: DOMAIN,
  oldSubdomains: '*.previews.example.app' as string | null,
  active: false,
  state: STATE,
  creates: [
    { kind: 'dns-record', name: DOMAIN },
    { kind: 'dns-record', name: `*.${DOMAIN}` },
    { kind: 'route', name: `${DOMAIN}/*` },
    { kind: 'route', name: `*.${DOMAIN}/*` },
  ],
};

let directory: string;
let output: string;
let errorOutput: string;
let requests: Array<string>;
let bodies: Array<Record<string, unknown>>;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'void-project-domain-'));
  output = '';
  errorOutput = '';
  requests = [];
  bodies = [];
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
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    errorOutput += String(chunk);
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

const FROM_PLATFORM = { installationId: 'installation-1', hostname: DOMAIN };

/** A platform that answers `answers` by path. `https` is what the domain itself answers, if anything. */
function servePlatform(
  answers: Record<string, (body: Record<string, unknown>) => Response>,
  https: ((hostname: string, init?: RequestInit) => Response | Promise<Response>) | null = () =>
    Response.json(FROM_PLATFORM),
): void {
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== 'api.test') {
      requests.push(`https ${url.hostname.replace(/^x[0-9a-z]+\./, '<name>.')}${url.pathname}`);
      if (!https) {
        throw new TypeError('fetch failed');
      }
      return https(url.hostname, init);
    }
    const path = url.pathname.replace('/operator/v1', '');
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const { responses } = body;
    bodies.push(body);
    requests.push(
      `${path}${body.dryRun ? ' (plan)' : ''}${responses ? ` ${JSON.stringify(responses)}` : ''}`,
    );
    return (
      answers[path]?.(body) ??
      // What Hono answers on a platform that doesn't have the path.
      new Response('404 Not Found', { status: 404 })
    );
  });
}

/** The command only asks for a confirmation in a terminal. */
function openTerminal(): void {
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
const printed = () => plain(output);
const plain = (written: string) =>
  stripVTControlCharacters(written)
    .replaceAll(/[│┌└├╭╮╰╯─]/g, ' ')
    .replaceAll(/\s+/g, ' ');

const CHECK_PLAN =
  'Run this command with `--plan`, and check which project has the domain and what would change.';
const CHECK_THEN_FINISH = `${CHECK_PLAN} If that's still right, run it again to finish the setup.`;

type SetupStep = 'access' | 'dns' | 'https' | 'done';

function setupSteps(...steps: Array<SetupStep>) {
  return () => Response.json({ domain: domainStatus(steps.shift()!) });
}

/** The setup goes on up to `step`, and then the response to the next request is for another run. */
function setupStartsAgain({ after, at }: { after: Array<SetupStep>; at: SetupStep }) {
  const steps = [...after];
  return () => {
    const step = steps.shift();
    return Response.json({
      domain: step ? domainStatus(step, true) : domainStatus(at, true, 2),
    });
  };
}

/** Both first steps complete, and the platform rejects the responses of the HTTPS check. */
function setupWithFailingCheck() {
  const steps = setupSteps('dns', 'https');
  return ({ responses }: { responses?: unknown }) =>
    responses
      ? Response.json(
          {
            error: 'https_check_failed',
            message: `${DOMAIN} responds over HTTPS, but the response isn't from this Void platform.`,
          },
          { status: 409 },
        )
      : steps();
}

function domainStatus(step: SetupStep, subdomains = false, revision = 1) {
  return {
    hostname: DOMAIN,
    setup: { revision, step, error: null },
    oldSubdomains: '*.previews.example.app',
    state: { ...ASSIGNED, subdomains, oldSubdomainsServed: true },
  };
}

const WITH_SUBDOMAINS = { ...PLAN, state: { ...STATE, subdomains: true } };

/** The plan, and the assignment that follows it. */
function planned(plan: typeof PLAN | typeof WITH_SUBDOMAINS = PLAN) {
  return ({ dryRun }: Record<string, unknown>) =>
    Response.json(
      dryRun
        ? { ...plan, setup: null }
        : {
            ...plan,
            setup: { revision: 1, step: 'access', error: null },
            state: { ...plan.state, assignment: 'dom_1' },
          },
    );
}

/** Answers the question of the command and records what was on the terminal before it. */
async function answerConfirmation(answer: boolean) {
  openTerminal();
  const before = { stdout: '', stderr: '' };
  const asked = vi
    .spyOn(await import('../../src/cli/interactive-prompts.ts'), 'confirm')
    .mockImplementation(async (options) => {
      before.stdout = plain(output);
      before.stderr = plain(errorOutput);
      (options.output ?? process.stdout).write(options.message);
      return answer;
    });
  return { asked, before };
}

describe('void platform domain add', () => {
  it('only shows the plan with --plan', async () => {
    servePlatform({
      '/projects/previews/domain': () => Response.json(WITH_SUBDOMAINS),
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
    const redirected = WITH_SUBDOMAINS;

    it('is named before the confirmation', async () => {
      const { asked, before } = await answerConfirmation(false);
      servePlatform({ '/projects/previews/domain': () => Response.json(redirected) });

      await run('add', DOMAIN, '--project', 'previews');

      expect(asked).toHaveBeenCalledOnce();
      expect(before.stderr).toContain(PREPARATION);
      expect(requests).toEqual(['/projects/previews/domain (plan)']);
    });

    it('is named with --plan and with --json', async () => {
      const steps: Array<'dns' | 'https' | 'done'> = ['dns', 'https', 'done'];
      servePlatform({
        '/projects/previews/domain': planned(redirected),
        [`/project-domains/${DOMAIN}/continue`]: () =>
          Response.json({ domain: domainStatus(steps.shift()!, true) }),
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
      // The old subdomains are redirected already.
      expect(JSON.parse(output)).toMatchObject({ dryRun: false, active: true, preparation: null });
    });

    it('is named with --json while the certificate is missing', async () => {
      const steps: Array<'dns' | 'https'> = ['dns', 'https', 'https'];
      servePlatform(
        {
          '/projects/previews/domain': planned(redirected),
          [`/project-domains/${DOMAIN}/continue`]: () =>
            Response.json({ domain: domainStatus(steps.shift()!, true) }),
        },
        null,
      );

      await run('add', DOMAIN, '--project', 'previews', '--yes', '--json');

      expect(JSON.parse(output)).toMatchObject({ active: false, preparation: PREPARATION });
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

  it.each([false, true])(
    'mentions no old subdomains on a platform without an application domain (active: %s)',
    async (active) => {
      servePlatform({
        '/projects/previews/domain': planned({ ...WITH_SUBDOMAINS, oldSubdomains: null, active }),
        [`/project-domains/${DOMAIN}/continue`]: () => {
          const step =
            requests.length < 4 ? 'dns' : active || requests.length > 4 ? 'done' : 'https';
          return Response.json({ domain: { ...domainStatus(step, true), oldSubdomains: null } });
        },
      });

      await run('add', DOMAIN, '--project', 'previews', '--yes');

      expect(printed()).toContain('Subdomains are enabled.');
      expect(printed()).not.toContain('old subdomains');
    },
  );

  it('says how to try a failed step again', async () => {
    servePlatform({
      '/projects/previews/domain': planned(),
      [`/project-domains/${DOMAIN}/continue`]: () =>
        Response.json(
          { error: 'project_domain_step_failed', message: 'This step failed: no answer.' },
          { status: 502 },
        ),
    });

    await expect(run('add', DOMAIN, '--project', 'previews', '--yes')).rejects.toThrow(
      `This step failed: no answer. ${CHECK_THEN_FINISH}`,
    );
  });

  // Another administrator assigns the domain again, which goes back to the first step.
  describe.each<[during: string, after: Array<SetupStep>]>([
    ['the first step', []],
    ['the DNS step', ['dns']],
    ['the HTTPS check', ['dns', 'https']],
  ])('fails if the setup started again during %s', (_during, after) => {
    it.each<[at: SetupStep, responds: boolean]>([
      ['access', true],
      ['access', false],
      ['dns', true],
      ['dns', false],
      ['https', true],
      ['https', false],
      ['done', true],
      ['done', false],
    ])('and is at %s (the domain responds: %s)', async (at, responds) => {
      for (const flags of [[], ['--json']]) {
        output = '';
        servePlatform(
          {
            '/projects/previews/domain': planned(WITH_SUBDOMAINS),
            [`/project-domains/${DOMAIN}/continue`]: setupStartsAgain({ after, at }),
          },
          responds ? undefined : null,
        );

        await expect(
          run('add', DOMAIN, '--project', 'previews', '--yes', ...flags),
        ).rejects.toMatchObject({
          message: `The setup started again while this command ran. ${CHECK_THEN_FINISH}`,
          code: 'setup_restarted',
        });

        expect(printed()).not.toMatch(
          /already active|"active"|are redirected\. *$|HTTPS check|certificate/,
        );
      }
    });
  });

  describe.each<[failure: string, answer: () => Response]>([
    [
      'has an internal error',
      () => Response.json({ error: 'internal_error', message: 'Internal error.' }, { status: 500 }),
    ],
    ['returns an error page', () => new Response('<h1>502</h1>', { status: 502 })],
    [
      'does not respond',
      () => {
        throw new TypeError('fetch failed');
      },
    ],
  ])('if the platform %s at the HTTPS check', (_failure, answer) => {
    const failsAtTheCheck = () => {
      const steps = setupSteps('dns', 'https');
      return {
        [`/project-domains/${DOMAIN}/continue`]: () => (requests.length < 5 ? steps() : answer()),
      };
    };

    it('still waits for the certificate when the domain does not respond', async () => {
      servePlatform(
        { '/projects/previews/domain': planned(WITH_SUBDOMAINS), ...failsAtTheCheck() },
        null,
      );

      await run('add', DOMAIN, '--project', 'previews', '--yes', '--json');

      expect(requests.at(-1)).toBe(`/project-domains/${DOMAIN}/continue`);
      expect(JSON.parse(output)).toMatchObject({
        active: false,
        waiting: expect.stringContaining('Cloudflare is still issuing the certificate'),
      });
    });

    it('fails when it got the responses of the domain', async () => {
      servePlatform({
        '/projects/previews/domain': planned(WITH_SUBDOMAINS),
        ...failsAtTheCheck(),
      });

      await expect(run('add', DOMAIN, '--project', 'previews', '--yes')).rejects.toThrow(
        `The change may have been made. ${CHECK_THEN_FINISH}`,
      );
    });
  });

  it.each(['domain_not_found', 'preview_changed'])(
    'fails if the domain was removed or replaced while it does not respond (%s)',
    async (error) => {
      const steps = setupSteps('dns', 'https');
      servePlatform(
        {
          '/projects/previews/domain': planned(),
          [`/project-domains/${DOMAIN}/continue`]: () =>
            requests.length < 5
              ? steps()
              : Response.json(
                  { error, message: 'The domain changed.' },
                  { status: error === 'domain_not_found' ? 404 : 409 },
                ),
        },
        null,
      );

      await expect(run('add', DOMAIN, '--project', 'previews', '--yes')).rejects.toMatchObject({
        code: error,
      });
    },
  );

  it('is done if an open page completed the setup and the domain does not respond here', async () => {
    servePlatform(
      {
        '/projects/previews/domain': planned(WITH_SUBDOMAINS),
        [`/project-domains/${DOMAIN}/continue`]: setupSteps('dns', 'https', 'done'),
      },
      null,
    );

    await run('add', DOMAIN, '--project', 'previews', '--yes', '--json');

    expect(JSON.parse(output)).toMatchObject({ active: true, waiting: null });
  });

  it('runs one step after the other, then hands on what the domain says over HTTPS', async () => {
    servePlatform({
      '/projects/previews/domain': planned(),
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
      `/project-domains/${DOMAIN}/continue ${JSON.stringify({ domain: FROM_PLATFORM, subdomain: FROM_PLATFORM })}`,
    ]);
    // The state that the administrator confirmed, and each step of only this setup.
    expect(bodies[1]).toEqual({ hostname: DOMAIN, expected: STATE });
    const setupRun = { assignment: 'dom_1', revision: 1 };
    expect(bodies.slice(2)).toMatchObject([setupRun, setupRun, setupRun]);
    expect(printed()).toMatch(
      /Cloudflare Access and routing .*DNS records and Workers routes .*HTTPS check for example-previews\.dev/,
    );
    expect(printed()).toContain(
      'Subdomains are disabled. To enable them, set routing.subdomains in void.config.ts and deploy the project.',
    );
    expect(plain(errorOutput)).toContain(`Hostnames ${DOMAIN} Access`);
  });

  it("doesn't follow a redirect from a subdomain to the domain", async () => {
    // A real server, so that `fetch` handles the redirect itself.
    const server = createServer((request, response) => {
      if (request.url === `/${DOMAIN}`) {
        response.end(JSON.stringify(FROM_PLATFORM));
      } else {
        response.writeHead(301, { Location: `/${DOMAIN}` }).end();
      }
    }).listen(0, '127.0.0.1');
    onTestFinished(() => void server.close());
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const { fetch } = globalThis;
    servePlatform(
      {
        '/projects/previews/domain': planned(),
        [`/project-domains/${DOMAIN}/continue`]: setupSteps('dns', 'https', 'done'),
      },
      (hostname, init) => fetch(`http://127.0.0.1:${port}/${hostname}`, init),
    );

    await run('add', DOMAIN, '--project', 'previews', '--yes');

    expect(bodies.at(-1)).toMatchObject({
      responses: { domain: FROM_PLATFORM, subdomain: 'unreadable' },
    });
  });

  it('says that a domain is already active instead of checking it again', async () => {
    servePlatform({
      '/projects/previews/domain': planned({ ...WITH_SUBDOMAINS, active: true }),
      [`/project-domains/${DOMAIN}/continue`]: () =>
        Response.json({ domain: domainStatus(requests.length < 4 ? 'dns' : 'done', true) }),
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
    servePlatform(
      {
        '/projects/previews/domain': planned(WITH_SUBDOMAINS),
        [`/project-domains/${DOMAIN}/continue`]: setupWithFailingCheck(),
      },
      https,
    );

    await run('add', DOMAIN, '--project', 'previews', '--yes');

    expect(requests.at(-1)).toBe(
      `/project-domains/${DOMAIN}/continue {"domain":"unreadable","subdomain":"unreadable"}`,
    );
    expect(printed()).toContain(
      `${DOMAIN} responds over HTTPS, but the response isn't from this Void platform. The old subdomains keep working until then. ${CHECK_THEN_FINISH}`,
    );
    expect(printed()).not.toContain('HTTPS check');
  });

  it.each([
    [
      'the subdomain reaches another installation',
      { domain: FROM_PLATFORM, subdomain: { ...FROM_PLATFORM, installationId: 'installation-2' } },
    ],
    [
      'the domain reaches another project domain',
      { domain: { ...FROM_PLATFORM, hostname: 'other.dev' }, subdomain: FROM_PLATFORM },
    ],
    [
      'only the subdomain has a readable response',
      { domain: null, subdomain: { ...FROM_PLATFORM, installationId: 'installation-2' } },
    ],
  ])('sends both responses to the platform if %s', async (_name, { domain, subdomain }) => {
    servePlatform(
      {
        '/projects/previews/domain': planned(),
        [`/project-domains/${DOMAIN}/continue`]: setupWithFailingCheck(),
      },
      (hostname) => {
        const json = hostname === DOMAIN ? domain : subdomain;
        return json ? Response.json(json) : new Response('<h1>Sign in</h1>');
      },
    );

    await run('add', DOMAIN, '--project', 'previews', '--yes');

    expect(bodies.at(-1)).toMatchObject({
      responses: { domain: domain ?? 'unreadable', subdomain },
    });
  });

  it('shows what applies at the end, not what the plan said', async () => {
    const steps: Array<'dns' | 'https' | 'done'> = ['dns', 'https', 'done'];
    servePlatform({
      '/projects/previews/domain': planned(),
      // A deployment enables subdomains during the last step.
      [`/project-domains/${DOMAIN}/continue`]: () => {
        const step = steps.shift()!;
        return Response.json({ domain: domainStatus(step, step === 'done') });
      },
    });

    await run('add', DOMAIN, '--project', 'previews', '--yes', '--json');

    expect(JSON.parse(output)).toMatchObject({
      state: { subdomains: true },
      active: true,
      preparation: null,
    });
  });

  it('asks to check the plan if the project changed since then', async () => {
    servePlatform({
      '/projects/previews/domain': ({ dryRun }) =>
        dryRun
          ? Response.json(PLAN)
          : Response.json(
              { error: 'preview_changed', message: 'The project changed. Nothing was assigned.' },
              { status: 409 },
            ),
    });

    await expect(run('add', DOMAIN, '--project', 'previews', '--yes')).rejects.toThrow(
      `The project changed. Nothing was assigned. ${CHECK_PLAN}`,
    );
    expect(requests).toHaveLength(2);
  });

  it('says to check the plan when a response was lost', async () => {
    const lost = () => {
      throw new TypeError('fetch failed');
    };
    const add = () => run('add', DOMAIN, '--project', 'previews', '--yes');

    servePlatform({
      '/projects/previews/domain': ({ dryRun }) => (dryRun ? Response.json(PLAN) : lost()),
    });
    await expect(add()).rejects.toThrow(`The change may have been made. ${CHECK_THEN_FINISH}`);

    servePlatform({
      '/projects/previews/domain': planned(),
      [`/project-domains/${DOMAIN}/continue`]: lost,
    });
    await expect(add()).rejects.toThrow(`The change may have been made. ${CHECK_THEN_FINISH}`);

    servePlatform({ '/projects/previews/domain': lost });
    await expect(add()).rejects.toThrow(/failed\. Nothing changed\.$/);
  });

  it.each([
    [false, 'previews already has this domain. The command continues its setup.'],
    [true, 'previews already has this domain.'],
  ])(
    'says with --plan that the project already has the domain (active: %s)',
    async (active, line) => {
      servePlatform({
        '/projects/previews/domain': () => Response.json({ ...PLAN, active, state: ASSIGNED }),
      });

      await run('add', DOMAIN, '--project', 'previews', '--plan');

      expect(printed()).toContain(line);
      expect(printed().includes('continues')).toBe(!active);
    },
  );

  it('uses the domain as the platform returns it', async () => {
    servePlatform({
      '/projects/previews/domain': planned(),
      [`/project-domains/${DOMAIN}/continue`]: setupSteps('dns', 'https', 'done'),
    });

    await run('add', `${DOMAIN.toUpperCase()} `, '--project', 'previews', '--yes');

    expect(requests.slice(2, 4)).toEqual([
      `/project-domains/${DOMAIN}/continue`,
      `/project-domains/${DOMAIN}/continue`,
    ]);
    expect(printed()).toContain(`HTTPS check for ${DOMAIN}`);
  });

  it('keeps the plan and the question out of the JSON on stdout', async () => {
    const { before } = await answerConfirmation(true);
    const steps: Array<'dns' | 'https' | 'done'> = ['dns', 'https', 'done'];
    servePlatform({
      '/projects/previews/domain': planned(WITH_SUBDOMAINS),
      [`/project-domains/${DOMAIN}/continue`]: () =>
        Response.json({ domain: domainStatus(steps.shift()!, true) }),
    });

    await run('add', DOMAIN, '--project', 'previews', '--json');

    expect(JSON.parse(output)).toMatchObject({ hostname: DOMAIN, active: true });
    expect(before.stderr).toContain(`Hostnames ${DOMAIN} *.${DOMAIN}`);
    expect(before.stderr).toContain('first deploy a version that accepts both');
    expect(errorOutput).toContain('Assign this domain to previews?');
  });

  it('prints no JSON when the question is answered with no', async () => {
    await answerConfirmation(false);
    servePlatform({ '/projects/previews/domain': planned() });

    await expect(run('add', DOMAIN, '--project', 'previews', '--json')).rejects.toMatchObject({
      code: 'cancelled',
    });

    expect(output).toBe('');
    expect(requests).toEqual(['/projects/previews/domain (plan)']);
  });

  it('says to come back while Cloudflare issues the certificate', async () => {
    servePlatform(
      {
        '/projects/previews/domain': planned(),
        [`/project-domains/${DOMAIN}/continue`]: setupSteps('dns', 'https', 'https'),
      },
      null,
    );

    await run('add', DOMAIN, '--project', 'previews', '--yes');

    expect(printed()).toContain(
      `Cloudflare is still issuing the certificate. This can take up to 24 hours for a new domain. The old subdomains keep working until then. ${CHECK_THEN_FINISH}`,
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
  const target = { hostname: DOMAIN };

  it('sends what was confirmed, and shows the hostname and the warning on stderr with --json', async () => {
    const { before } = await answerConfirmation(true);
    const removal = {
      removedFrom: { slug: 'previews' },
      oldSubdomains: '*.previews.example.app',
      oldSubdomainsServed: false,
    };
    servePlatform({
      [path]: ({ dryRun }) =>
        Response.json(
          dryRun
            ? { ...removal, target, state: ASSIGNED }
            : { ...removal, deleted: { routes: 2, records: 2 }, unfinished: [] },
        ),
    });

    await run('remove', DOMAIN, '--json');

    expect(bodies[1]).toEqual({ expected: ASSIGNED });
    expect(JSON.parse(output)).toMatchObject({ deleted: { routes: 2, records: 2 } });
    expect(before.stderr).toContain(
      `previews will no longer be served on ${DOMAIN} and *.${DOMAIN}. *.previews.example.app returns 404 until the next deploy or rollback with routing.subdomains.`,
    );
    expect(errorOutput).toContain(`Remove ${DOMAIN}?`);
  });

  it('says what closed and which certificate to delete', async () => {
    servePlatform({
      [path]: () =>
        Response.json({
          target,
          removedFrom: { slug: 'previews' },
          state: ASSIGNED,
          oldSubdomains: '*.previews.example.app',
          oldSubdomainsServed: false,
          deleted: { routes: 2, records: 2 },
          unfinished: [],
        }),
    });

    await run('remove', DOMAIN, '--yes');

    expect(requests).toEqual([`${path} (plan)`, path]);
    expect(plain(errorOutput)).toContain(
      'previews will no longer be served on example-previews.dev and *.example-previews.dev.',
    );
    for (const line of [
      'previews is no longer served on example-previews.dev',
      '2 Workers routes and 2 DNS records deleted',
      'If you no longer need the subdomains *.previews.example.app, delete their certificate in Cloudflare.',
    ]) {
      expect(printed()).toContain(line);
    }
  });

  it.each<[name: string, answer: () => Response]>([
    [
      'was lost',
      () => {
        throw new TypeError('fetch failed');
      },
    ],
    ["isn't from the platform", () => new Response('<h1>A timeout occurred</h1>', { status: 524 })],
    [
      "doesn't say whether it was removed",
      () =>
        Response.json(
          { error: 'internal_error', message: 'The operator request failed.' },
          { status: 500 },
        ),
    ],
  ])(
    'says to check who has the domain if the response to the removal %s',
    async (_name, answer) => {
      servePlatform({
        [path]: ({ dryRun }) => {
          if (!dryRun) {
            return answer();
          }
          return Response.json({
            target,
            removedFrom: { slug: 'previews' },
            state: ASSIGNED,
            oldSubdomains: null,
          });
        },
      });

      await expect(run('remove', DOMAIN, '--yes')).rejects.toThrow(
        `The domain may already be removed. ${CHECK_PLAN} If no project has it, it was removed.`,
      );
    },
  );

  it('asks to check the plan if another project has the domain by now', async () => {
    servePlatform({
      [path]: ({ dryRun }) =>
        dryRun
          ? Response.json({ target, removedFrom: { slug: 'previews' }, state: ASSIGNED })
          : Response.json(
              { error: 'preview_changed', message: 'The domain changed.' },
              { status: 409 },
            ),
    });

    await expect(run('remove', DOMAIN, '--yes')).rejects.toThrow(
      `The domain changed. ${CHECK_PLAN}`,
    );
  });

  it('asks on stderr, so that the question is visible with stdout in a file', async () => {
    const { asked, before } = await answerConfirmation(false);
    servePlatform({
      [path]: () => Response.json({ target, removedFrom: { slug: 'previews' }, state: ASSIGNED }),
    });

    await run('remove', DOMAIN);

    expect(asked).toHaveBeenCalledOnce();
    expect(before.stderr).toContain('previews will no longer be served');
    expect(plain(errorOutput)).toContain(`Remove ${DOMAIN}?`);
    expect(plain(errorOutput)).toContain('Nothing changed.');
    expect(output).toBe('');

    errorOutput = '';
    await run('remove', DOMAIN, '--plan');
    expect(printed()).toContain('previews will no longer be served');
    expect(errorOutput).toBe('');
  });

  it('says what the platform still has to finish', async () => {
    servePlatform({
      [path]: () =>
        Response.json({
          target,
          removedFrom: { slug: 'previews' },
          state: ASSIGNED,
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

    expect(printed()).toContain('Access: Cloudflare did not answer The platform tries this again');
    expect(printed()).toContain(
      'DNS records and Workers routes: refused The platform tries this again',
    );
  });
});

describe('a repeated option', () => {
  it.each([
    ['add', '--project', 'staging', 'production'],
    ['add', '--connection', 'staging', 'production'],
    ['add', '--timeout', '10', '20'],
    ['remove', '--connection', 'staging', 'production'],
    ['remove', '--timeout', '10', '20'],
  ])('is refused by %s %s', (command, option, first, second) => {
    expect(() =>
      parseOperatorArgs(['domain', command, DOMAIN, option, first, option, second]),
    ).toThrow(`${option}`);
  });
});

describe('void domain with a separate project domain', () => {
  it.each([
    {
      subdomains: true,
      listed: ` including *.${DOMAIN}`,
      status: `Status: active Subdomains: *.${DOMAIN}`,
    },
    { subdomains: false, listed: '', status: 'Subdomains: Disabled. To enable them, set' },
  ])('shows it with subdomains $subdomains', async ({ subdomains, listed, status }) => {
    vi.stubGlobal(
      'fetch',
      withPlatformDiscovery(async (input: string | URL | Request) => {
        const { pathname } = new URL(input instanceof Request ? input.url : input);
        return pathname.endsWith('/domains')
          ? Response.json([
              { id: 'dom_1', hostname: DOMAIN, status: 'active', project_domain: true, subdomains },
              { id: 'dom_2', hostname: 'www.example.com', status: 'pending' },
            ])
          : Response.json([{ id: 'proj_1', slug: 'previews', role: 'owner', status: 'active' }]);
      }),
    );

    await runDomainCommand(directory, { subcommand: 'list', projectSlug: 'previews' });

    expect(printed()).toContain(
      `${DOMAIN} active${listed} managed by a platform administrator www.example.com pending`,
    );

    output = '';
    await runDomainCommand(directory, {
      subcommand: 'status',
      hostname: DOMAIN,
      projectSlug: 'previews',
    });
    expect(printed()).toContain(status);
    expect(printed().includes(`*.${DOMAIN}`)).toBe(subdomains);
  });
});
