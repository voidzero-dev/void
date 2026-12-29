import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { runOperatorCommand } from '../../src/cli/operator-cmd.ts';
import { savePlatformConnection } from '../../src/cli/platform-registry.ts';
import { parseOperatorArgs } from '../helpers/cli-args.ts';

const prompt = vi.hoisted(() => ({ confirm: vi.fn() }));
vi.mock('../../src/cli/interactive-prompts.ts', async (original) => ({
  ...(await original<typeof import('../../src/cli/interactive-prompts.ts')>()),
  confirm: prompt.confirm,
}));

const PREVIEW = {
  dryRun: true,
  action: 'features.set',
  target: { feature: 'vectorize', state: 'on' },
  changed: true,
  title: 'Vectorize',
  plural: false,
  cost: 'Cloudflare bills the platform’s account.',
  projectLimit: null,
  warning: null,
  permissions: ['Account → Vectorize → Write'],
  platform: { name: 'Example', domain: 'example.app' },
  current: 'off',
  projects: [],
  work: [],
  whenOff: { applies: 'next-deploy', keeps: 'No index is deleted.' },
};
/** What an API that sets the fallback origin of custom domains adds. */
const CUSTOM_DOMAINS = {
  ...PREVIEW,
  title: 'Custom domains',
  plural: true,
  setsFallbackOrigin: true,
};
const CHANGED = { action: 'features.set', changed: true, published: true };

const terminals = [process.stdin, process.stderr].map((stream) => ({
  stream,
  isTTY: Object.getOwnPropertyDescriptor(stream, 'isTTY'),
}));

let directory: string;
let paths: Array<string>;
let bodies: Array<Record<string, unknown>>;
let written: string;
let printedTo: { stdout: string; stderr: string };

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'void-operator-feature-'));
  vi.stubEnv('VOID_PLATFORM_REGISTRY_DIR', directory);
  vi.stubEnv('VOID_API_URL', 'https://api.example.app');
  vi.stubEnv('VOID_OPERATOR_TOKEN', 'operator');
  savePlatformConnection({
    accountId: null,
    apiUrl: 'https://api.example.app',
    applicationDomain: null,
    displayName: 'Example',
    installationId: null,
    kind: 'connected',
    proxyUrl: null,
  });
  paths = [];
  bodies = [];
  written = '';
  printedTo = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr'] as const) {
    vi.spyOn(process[name], 'write').mockImplementation((chunk) => {
      written += String(chunk);
      printedTo[name] += String(chunk);
      return true;
    });
  }
  vi.spyOn(console, 'log').mockImplementation((line) => {
    written += `${line}\n`;
    printedTo.stdout += `${line}\n`;
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  prompt.confirm.mockReset();
  for (const { stream, isTTY } of terminals) {
    if (isTTY) {
      Object.defineProperty(stream, 'isTTY', isTTY);
    } else {
      Reflect.deleteProperty(stream, 'isTTY');
    }
  }
  await rm(directory, { recursive: true, force: true });
});

function serve(...answers: Array<Response>): void {
  vi.stubGlobal('fetch', async (input: URL, init: RequestInit) => {
    expect(input.pathname).toMatch(/^\/operator\/v1\/features\//);
    paths.push(input.pathname);
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    const answer = answers.shift();
    if (!answer) {
      throw new Error('Unexpected request');
    }
    return answer;
  });
}

function run(...args: Array<string>): Promise<void> {
  return runOperatorCommand(parseOperatorArgs(['feature', ...args]));
}

const printed = () => stripVTControlCharacters(written);

it('names the permissions that the platform can’t check', async () => {
  for (const { stream } of terminals) {
    Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
  }
  serve(
    Response.json({
      ...PREVIEW,
      permissions: ['Account → Containers → Edit'],
      uncheckedPermissions: ['Account → Cloudchamber → Edit'],
    }),
  );
  await run('sandbox', 'on', '--plan');
  expect(printed()).toMatch(/also needs Account → Cloudchamber → Edit, which Void can't check/);
});

it('shows what turning a feature on means, asks, and turns it on', async () => {
  for (const { stream } of terminals) {
    Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
  }
  serve(Response.json(PREVIEW), Response.json(CHANGED));
  prompt.confirm.mockResolvedValue(true);
  await run('vectorize', 'on');

  expect(prompt.confirm).toHaveBeenCalledWith(expect.objectContaining({ message: 'Turn it on?' }));
  expect(bodies).toEqual([
    { state: 'on', dryRun: true },
    { state: 'on', confirmed: { current: 'off', projects: [], work: [] } },
  ]);
  expect(printed()).toContain('Turn on Vectorize');
  expect(printed()).toMatch(/Platform\s+Example \(example\.app\)/);
  expect(printed()).toMatch(/Token\s+can reach Vectorize/);
  expect(printed()).toMatch(/Cost\s+Cloudflare bills the platform’s account\./);
  expect(printed()).not.toMatch(/Limit|Note/);
  expect(printed()).toContain('Vectorize is on. It reaches every location within about a minute.');
});

it('says what it changes in Cloudflare before it turns on custom domains', async () => {
  const work = ["sets cname.example.app as the zone's fallback origin"];
  serve(Response.json({ ...CUSTOM_DOMAINS, work }));
  await run('custom-domains', 'on', '--plan');
  expect(printed()).toMatch(/Also\s+sets cname\.example\.app as the zone's fallback origin/);
});

it.each([
  ['off', ['--yes']],
  ['off', ['--plan']],
  ['off', ['--plan', '--json']],
  ['on', ['--yes']],
])(
  'changes nothing when the platform can’t set the fallback origin, with custom domains %s: %j',
  async (current, flags) => {
    // The previous API. Its empty `work` doesn't say that the fallback origin is missing.
    const preview = { ...PREVIEW, title: 'Custom domains', plural: true };
    serve(
      Response.json({ ...preview, current, changed: current === 'off' }),
      Response.json(CHANGED),
    );
    await expect(run('custom-domains', 'on', ...flags)).rejects.toMatchObject({
      code: 'unsupported',
      message: expect.stringMatching(
        /can't set the fallback origin.*`void platform upgrade`.*Nothing changed\.$/,
      ),
    });
    expect(bodies).toEqual([{ state: 'on', dryRun: true }]);
    expect(printed()).toBe('');
  },
);

it('turns custom domains off on a platform that can’t set the fallback origin', async () => {
  serve(
    Response.json({ ...PREVIEW, title: 'Custom domains', plural: true, current: 'on' }),
    Response.json(CHANGED),
  );
  await run('custom-domains', 'off', '--yes');
  expect(bodies[1]).toMatchObject({ state: 'off', confirmed: { current: 'on' } });
});

it('doesn’t suggest the upgrade that turns custom domains on without their fallback origin', async () => {
  serve(Response.json({ error: 'not_found', message: 'Unknown endpoint.' }, { status: 404 }));
  await expect(run('custom-domains', 'on', '--yes')).rejects.toMatchObject({
    code: 'unsupported',
    message: expect.stringMatching(/`void platform upgrade`, then try again\./),
  });
});

it('repairs custom domains that are on without their setup', async () => {
  const work = ["sets cname.example.app as the zone's fallback origin"];
  const preview = {
    ...CUSTOM_DOMAINS,
    changed: false,
    current: 'on',
    work,
  };
  serve(Response.json(preview));
  await run('custom-domains', 'on', '--plan');
  expect(printed()).toContain('Repair Custom domains');
  expect(printed()).toMatch(/Also\s+sets cname\.example\.app/);
  expect(printed()).toContain('Custom domains are already on.');

  serve(Response.json(preview), Response.json({ ...CHANGED, changed: false, repaired: true }));
  await run('custom-domains', 'on', '--yes');
  // The request says that they were on, so it can't turn them on again.
  expect(paths.at(-1)).toBe('/operator/v1/features/custom-domains');
  expect(bodies.at(-1)).toEqual({
    state: 'on',
    confirmed: { current: 'on', projects: [], work, repair: true },
  });
  expect(printed()).toContain('Void set the fallback origin.');
});

it('sends security audits again that are on with work left', async () => {
  const work = ['starts scanning again with the saved mode, All projects'];
  serve(
    Response.json({ ...PREVIEW, title: 'Security audits', changed: false, current: 'on', work }),
    Response.json({ ...CHANGED, changed: false, repaired: false }),
  );
  await run('security-audits', 'on', '--yes');
  expect(paths).toEqual(Array(2).fill('/operator/v1/features/security-audits'));
  expect(bodies[1]).toEqual({
    state: 'on',
    confirmed: { current: 'on', projects: [], work, repair: true },
  });
  expect(printed()).toContain('already on.');
});

it('shows the limit and the warning of a feature before it is turned on', async () => {
  const answer = { ...PREVIEW, projectLimit: '20 projects at most.', warning: 'Read this first.' };
  serve(
    Response.json(answer),
    Response.json({ ...answer, work: ['starts scanning again'] }),
    Response.json({ ...answer, current: 'on' }),
  );
  await run('pipelines', 'on', '--plan');
  expect(printed()).toMatch(/Limit\s+20 projects at most\./);
  expect(printed()).toMatch(/Note\s+Read this first\./);

  written = '';
  await run('pipelines', 'on', '--plan');
  expect(printed()).toMatch(/Also\s+starts scanning again/);
  expect(printed()).not.toContain('Read this first.');

  written = '';
  await run('pipelines', 'off', '--plan');
  expect(printed()).not.toMatch(/Limit|Note/);
});

it('names the projects that use a feature before it is turned off', async () => {
  serve(
    Response.json({
      ...PREVIEW,
      title: 'Images',
      plural: true,
      projects: [{ slug: 'web' }, { slug: 'docs' }],
      whenOff: {
        applies: 'now',
        stops: 'getting images',
        because: 'Void resizes and converts their images, so live apps stop showing them.',
        keeps: 'Nothing is deleted.',
      },
    }),
  );
  await run('images', 'off', '--plan');
  expect(bodies).toEqual([{ state: 'off', dryRun: true }]);
  expect(printed()).toMatch(/Used by\s+2 projects: web, docs/);
  expect(printed()).toMatch(/Applies\s+within about a minute/);
  // A long value continues below itself, inside the box. Windows can draw it with ASCII borders.
  expect(printed()).toMatch(/^\S {12}\w/m);
  const withoutBorders = printed().replaceAll(/^\S|\S$/gm, '');
  expect(withoutBorders.replaceAll(/\s+/g, ' ')).toContain(
    'Stops getting images. Void resizes and converts their images, so live apps stop showing them.',
  );
  expect(printed()).toMatch(/Stays\s+Nothing is deleted\./);
  expect(printed()).toContain('Nothing changed.');
});

it('sends back what it showed, so the platform can compare it', async () => {
  const shown = {
    current: 'on',
    projects: [{ id: 'project-web', slug: 'web' }],
    work: ['does something else too'],
  };
  serve(
    Response.json({ ...PREVIEW, ...shown }),
    Response.json(
      { error: 'preview_changed', message: 'The platform changed after the preview.' },
      { status: 409 },
    ),
  );
  await expect(run('images', 'off', '--yes')).rejects.toMatchObject({ code: 'preview_changed' });
  expect(printed()).toMatch(/Also\s+does something else too/);
  expect(bodies[1]).toEqual({
    state: 'off',
    confirmed: { ...shown, projects: ['project-web'] },
  });
});

it('names the command that comes first when a feature needs another one', async () => {
  serve(
    Response.json(
      {
        error: 'invalid_state',
        message: 'Web Search is a part of AI, which is off. Turn on AI first.',
        details: { requires: 'ai' },
      },
      { status: 409 },
    ),
  );
  await expect(run('web-search', 'on', '--yes')).rejects.toMatchObject({
    message:
      'Web Search is a part of AI, which is off. Turn on AI first. Run: void platform feature ai on',
  });
});

it.each([
  [
    'web-search',
    409,
    { error: 'invalid_state', message: 'Turn on AI first.', details: { requires: 'ai' } },
    /Run: void platform feature ai on --connection (['"])My team\1$/,
  ],
  [
    'vectorize',
    404,
    { error: 'not_found', message: 'Unknown operator API endpoint.' },
    /`void platform upgrade [0-9a-f]{20} --vectorize`/,
  ],
  [
    'custom-domains',
    200,
    { ...CUSTOM_DOMAINS, setsFallbackOrigin: undefined },
    /`void platform upgrade [0-9a-f]{20}`, then try again\./,
  ],
])(
  'names the platform of --connection in the next command: %s',
  async (name, status, body, command) => {
    const { id } = savePlatformConnection({
      accountId: null,
      apiUrl: 'https://api.team.example',
      applicationDomain: null,
      displayName: 'My team',
      installationId: null,
      kind: 'connected',
      proxyUrl: null,
    });
    serve(Response.json(body, { status }));
    const error = await run(name, 'on', '--yes', '--connection', 'My team').catch(
      (thrown: unknown) => thrown as Error,
    );
    expect((error as Error).message).toMatch(command);
    expect((error as Error).message.includes(id)).toBe(status !== 409);
  },
);

it('sends the setting again when the feature already is on, without asking', async () => {
  serve(
    Response.json({ ...PREVIEW, current: 'on', changed: false }),
    Response.json({ ...CHANGED, changed: false }),
  );
  await run('vectorize', 'on', '--yes');
  // The platform turns nothing on for this, also when someone turned it off in between.
  expect(bodies[1]).toMatchObject({ state: 'on', confirmed: { current: 'on' } });
  expect(printed()).toContain('Vectorize is already on.');
  expect(printed()).not.toContain('Turn on Vectorize');
});

it("says so when the setting is saved but hasn't reached the Workers", async () => {
  serve(Response.json(PREVIEW), Response.json({ ...CHANGED, published: false }));
  await run('vectorize', 'on', '--yes');
  expect(printed()).toContain("is saved as on, but Void couldn't tell the platform's Workers yet");
});

it('shows the change on stderr before it asks with --json', async () => {
  for (const { stream } of terminals) {
    Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
  }
  serve(Response.json(PREVIEW), Response.json(CHANGED));
  let shown = '';
  prompt.confirm.mockImplementation(async () => {
    shown = stripVTControlCharacters(printedTo.stderr);
    return true;
  });
  await run('vectorize', 'on', '--json');
  expect(prompt.confirm).toHaveBeenCalledWith(expect.objectContaining({ output: process.stderr }));
  expect(shown).toContain('Turn on Vectorize');
  expect(shown).toMatch(/Cost\s+Cloudflare bills the platform’s account\./);
  expect(JSON.parse(printedTo.stdout)).toEqual(CHANGED);
});

it('shows a repair on stderr before it asks with --json', async () => {
  for (const { stream } of terminals) {
    Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
  }
  const work = ["sets cname.example.app as the zone's fallback origin"];
  const repaired = { ...CHANGED, changed: false, repaired: true };
  serve(
    Response.json({ ...CUSTOM_DOMAINS, changed: false, current: 'on', work }),
    Response.json(repaired),
  );
  let shown = '';
  prompt.confirm.mockImplementation(async () => {
    shown = stripVTControlCharacters(printedTo.stderr);
    return true;
  });
  await run('custom-domains', 'on', '--json');
  expect(shown).toContain('Repair Custom domains');
  expect(shown).toMatch(/Also\s+sets cname\.example\.app/);
  expect(bodies[1]).toMatchObject({ confirmed: { current: 'on', work, repair: true } });
  expect(JSON.parse(printedTo.stdout)).toEqual(repaired);
});

it('prints only JSON with --json', async () => {
  serve(Response.json(PREVIEW), Response.json(CHANGED));
  await run('vectorize', 'on', '--yes', '--json');
  expect(JSON.parse(written)).toEqual(CHANGED);
});

it.each([
  ['vectorize', 'on', 'void platform upgrade --vectorize'],
  ['vectorize', 'off', 'void platform upgrade`, then try again'],
])('says how to upgrade a platform without feature settings: %s %s', async (...cases) => {
  const [name, state, command] = cases;
  serve(
    Response.json(
      { error: 'not_found', message: 'Unknown operator API endpoint.' },
      { status: 404 },
    ),
  );
  await expect(run(name, state, '--yes')).rejects.toMatchObject({
    code: 'unsupported',
    message: expect.stringContaining(command),
  });
  expect(bodies).toHaveLength(1);
});

it('accepts only on and off', async () => {
  serve();
  await expect(run('vectorize', 'enabled', '--yes')).rejects.toThrow(
    'Usage: void platform feature <name> <on|off>.',
  );
});
