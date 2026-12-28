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
  cost: "billed to the platform's account",
  permissions: ['Account → Vectorize → Write'],
  platform: { name: 'Example', domain: 'example.app' },
  projects: [],
  setup: null,
  whenOff: { applies: 'next-deploy', keeps: 'No index is deleted.' },
};
const CHANGED = { action: 'features.set', changed: true, published: true };

const terminals = [process.stdin, process.stderr].map((stream) => ({
  stream,
  isTTY: Object.getOwnPropertyDescriptor(stream, 'isTTY'),
}));

let directory: string;
let bodies: Array<Record<string, unknown>>;
let written: string;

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
  bodies = [];
  written = '';
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, 'write').mockImplementation((chunk) => {
      written += String(chunk);
      return true;
    });
  }
  vi.spyOn(console, 'log').mockImplementation((line) => {
    written += `${line}\n`;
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

it('shows what turning a feature on means, asks, and turns it on', async () => {
  for (const { stream } of terminals) {
    Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
  }
  serve(Response.json(PREVIEW), Response.json(CHANGED));
  prompt.confirm.mockResolvedValue(true);
  await run('vectorize', 'on');

  expect(prompt.confirm).toHaveBeenCalledWith(expect.objectContaining({ message: 'Turn it on?' }));
  expect(bodies).toEqual([{ state: 'on', dryRun: true }, { state: 'on' }]);
  expect(printed()).toContain('Turn on Vectorize');
  expect(printed()).toMatch(/Platform\s+Example \(example\.app\)/);
  expect(printed()).toMatch(/Token\s+can reach Vectorize/);
  expect(printed()).toMatch(/Cost\s+billed to the platform's account/);
  expect(printed()).toContain('Vectorize is on. It reaches every location within about a minute.');
});

it('says what it changes in Cloudflare before it turns on custom domains', async () => {
  const setup = "sets cname.example.app as the zone's fallback origin";
  serve(Response.json({ ...PREVIEW, title: 'Custom domains', plural: true, setup }));
  await run('custom-domains', 'on', '--plan');
  expect(printed()).toMatch(/Setup\s+sets cname\.example\.app as the zone's fallback origin/);
});

it('repairs custom domains that are on without their setup', async () => {
  const setup = "sets cname.example.app as the zone's fallback origin";
  const preview = { ...PREVIEW, title: 'Custom domains', plural: true, changed: false, setup };
  serve(Response.json(preview));
  await run('custom-domains', 'on', '--plan');
  expect(printed()).toContain('Repair Custom domains');
  expect(printed()).toMatch(/Setup\s+sets cname\.example\.app/);
  expect(printed()).toContain('Custom domains are already on.');

  serve(Response.json(preview), Response.json({ ...CHANGED, changed: false, repaired: true }));
  await run('custom-domains', 'on', '--yes');
  expect(bodies.at(-1)).toEqual({ state: 'on' });
  expect(printed()).toContain('Void repaired the setup in Cloudflare.');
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
        because: 'The platform makes each one for them.',
        keeps: 'Nothing is deleted.',
      },
    }),
  );
  await run('images', 'off', '--plan');
  expect(bodies).toEqual([{ state: 'off', dryRun: true }]);
  expect(printed()).toMatch(/Used by\s+2 projects: web, docs/);
  expect(printed()).toMatch(/Applies\s+within about a minute/);
  expect(printed()).toMatch(/Stops\s+getting images\. The platform makes each one for them\./);
  expect(printed()).toMatch(/Stays\s+Nothing is deleted\./);
  expect(printed()).toContain('Nothing changed.');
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

it('sends the setting again when the feature already is on, without asking', async () => {
  serve(
    Response.json({ ...PREVIEW, changed: false }),
    Response.json({ ...CHANGED, changed: false }),
  );
  await run('vectorize', 'on', '--yes');
  expect(bodies).toHaveLength(2);
  expect(printed()).toContain('Vectorize is already on.');
  expect(printed()).not.toContain('Turn on Vectorize');
});

it("says so when the setting is saved but hasn't reached the Workers", async () => {
  serve(Response.json(PREVIEW), Response.json({ ...CHANGED, published: false }));
  await run('vectorize', 'on', '--yes');
  expect(printed()).toContain("is saved as on, but Void couldn't tell the platform's Workers yet");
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
