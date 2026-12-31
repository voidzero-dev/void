import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { spawn } from 'cross-spawn';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';

// Gated live e2e for `void deploy` to a Void platform. Runs only when VOID_E2E_PLATFORM_URL and
// VOID_E2E_NAMESPACE are set, and skips each test otherwise; no CI job sets the platform URL.
// See README.md in this directory for credentials, project names and retention.

// Read env inside hooks and tests, never at module load: Vitest collects this file before the
// runner injects the job env.
function platformUrl(): string {
  return process.env.VOID_E2E_PLATFORM_URL ?? '';
}
function namespace(): string {
  return process.env.VOID_E2E_NAMESPACE ?? '';
}
// Live platform deploys are unverified on Windows.
function e2eEnabled(): boolean {
  return platformUrl().length > 0 && namespace().length > 0 && process.platform !== 'win32';
}
const SKIP_NOTE = 'VOID_E2E_PLATFORM_URL + VOID_E2E_NAMESPACE not set (or win32) — skipped';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const CLI_ENTRY = join(ROOT, 'packages', 'void', 'dist', 'cli', 'cli.mjs');
// A guess with room to spare: a deploy of these apps takes about a minute, and a first deploy also
// provisions the project's database. Each spawn is bounded below the hook and test timeouts.
const DEPLOY_TIMEOUT_MS = 480_000;
// A guess: a minute for a new hostname's route to propagate, with room for slow requests.
const URL_CHECK_MS = 120_000;
// Each test's bound: its deploys one after another, plus the URL check.
const ONE_DEPLOY_TEST_MS = DEPLOY_TIMEOUT_MS + URL_CHECK_MS;
const TWO_DEPLOYS_TEST_MS = 2 * DEPLOY_TIMEOUT_MS + URL_CHECK_MS;

type Deploy = { status: number | null; output: string };

let staticApp: IsolatedPlayground | undefined;
let pagesApp: IsolatedPlayground | undefined;

function slug(app: 'static' | 'pages'): string {
  return `void-e2e-${namespace()}-${app}`;
}

/** The CLI's env: the selected platform with the operator's saved login or `VOID_TOKEN`. */
function cliEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, VOID_API_URL: platformUrl() };
  delete env.VOID_DEPLOY_DEBUG;
  delete env.VOID_PROJECT;
  for (const name of Object.keys(env)) {
    if (name.startsWith('VOID_E2E_')) {
      delete env[name];
    }
  }
  return env;
}

/** Run `void deploy` in `cwd` without a terminal, as CI does, and collect what it prints. */
function deploy(cwd: string, args: Array<string>, onOutput?: (output: string) => void) {
  const child = spawn('node', [CLI_ENTRY, 'deploy', ...args], {
    cwd,
    env: cliEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const collect = (chunk: Buffer) => {
    output += chunk.toString();
    onOutput?.(output);
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  const timer = setTimeout(() => child.kill('SIGTERM'), DEPLOY_TIMEOUT_MS);
  return new Promise<Deploy>((resolve) => {
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, output: stripVTControlCharacters(output) });
    });
  });
}

/** The deployed app's URL, from the title of the summary box. */
function deployedUrl(output: string): string | undefined {
  return output.match(/╭─ (https:\/\/\S+)/)?.[1];
}

/**
 * Whether the app answers: a 200, or a redirect to Cloudflare Access when the platform's apps
 * sit behind it. Retries while a new hostname's route propagates.
 */
async function answers(url: string, signal: AbortSignal): Promise<string> {
  let last = 'no response';
  const within = AbortSignal.any([AbortSignal.timeout(URL_CHECK_MS), signal]);
  while (!within.aborted) {
    try {
      const res = await fetch(url, { redirect: 'manual', signal: within });
      const location = res.headers.get('location') ?? '';
      if (res.status === 200 || location.includes('cloudflareaccess.com')) {
        return 'ok';
      }
      last = `HTTP ${res.status}`;
    } catch (error) {
      last = String(error);
    }
    await delay(3000, undefined, { signal: within }).catch(() => {});
  }
  return last;
}

describe('void deploy to a Void platform (live)', () => {
  beforeAll(async () => {
    if (!e2eEnabled()) {
      return;
    }
    staticApp = await createIsolatedPlayground(ROOT, 'playground/static-pages');
    pagesApp = await createIsolatedPlayground(ROOT, 'playground/react-pages');
    console.log(`live platform deploy fixtures: ${staticApp.root}, ${pagesApp.root}`);
  });

  afterAll(async () => {
    // Only the local copies go. The platform projects and their deployments stay.
    await staticApp?.cleanup();
    await pagesApp?.cleanup();
  });

  it(
    'deploys a static site, then redeploys it unchanged',
    async (ctx) => {
      if (!e2eEnabled() || !staticApp) {
        ctx.skip(SKIP_NOTE);
        return;
      }
      // `--project` creates the project when it does not exist yet.
      const first = await deploy(staticApp.root, ['--project', slug('static')]);
      expect(first.status, first.output).toBe(0);
      expect(first.output).toContain('Built in');
      expect(first.output).toContain('Successfully deployed');
      const url = deployedUrl(first.output);
      expect(url, first.output).toBeDefined();
      expect(await answers(url!, ctx.signal)).toBe('ok');

      const again = await deploy(staticApp.root, ['--project', slug('static')]);
      expect(again.status, again.output).toBe(0);
      expect(again.output).toMatch(/\(\d+ unchanged, \d+ uploaded\)/);
      expect(again.output).toContain('Successfully deployed');
    },
    TWO_DEPLOYS_TEST_MS,
  );

  it(
    'deploys an app with a Worker, assets and migrations',
    async (ctx) => {
      if (!e2eEnabled() || !pagesApp) {
        ctx.skip(SKIP_NOTE);
        return;
      }
      const result = await deploy(pagesApp.root, ['--project', slug('pages')]);
      expect(result.status, result.output).toBe(0);
      expect(result.output).toContain('Successfully deployed');
      expect(result.output).toMatch(/\d+ worker module/);
      const url = deployedUrl(result.output);
      expect(url, result.output).toBeDefined();
      expect(await answers(url!, ctx.signal)).toBe('ok');
    },
    ONE_DEPLOY_TEST_MS,
  );

  it(
    'refuses a second deploy while the first runs, and names it',
    async (ctx) => {
      if (!e2eEnabled() || !pagesApp) {
        ctx.skip(SKIP_NOTE);
        return;
      }
      const root = pagesApp.root;
      let second: Promise<Deploy> | undefined;
      // Start the second once the first is with the platform. It reuses the first's build output.
      const first = deploy(root, ['--project', slug('pages')], (output) => {
        if (!second && output.includes('Sending the deploy to the platform')) {
          second = deploy(root, ['--project', slug('pages'), '--skip-build']);
        }
      });
      const firstResult = await first;
      expect(firstResult.status, firstResult.output).toBe(0);
      expect(second, 'the first deploy never reached the platform').toBeDefined();
      const secondResult = await second!;
      // Without a terminal it cannot ask, so it stops and says what is in the way.
      expect(
        secondResult.output,
        'the second deploy did not overlap the first; the platform finished too quickly',
      ).toMatch(/Another deploy(?:ment| or rollback) of this project is running/);
      expect(secondResult.status).not.toBe(0);
      expect(secondResult.output).toContain('void project cancel');
    },
    TWO_DEPLOYS_TEST_MS,
  );

  it(
    'stops before uploading when the build fails, and saves its output',
    async (ctx) => {
      if (!e2eEnabled() || !pagesApp) {
        ctx.skip(SKIP_NOTE);
        return;
      }
      const broken = join(pagesApp.root, 'pages', 'zz-e2e-broken.tsx');
      await writeFile(
        broken,
        "import missing from './does-not-exist';\nexport default function Broken() { return missing; }\n",
      );
      try {
        const result = await deploy(pagesApp.root, ['--project', slug('pages')]);
        expect(result.status).not.toBe(0);
        expect(result.output).toContain('Build failed');
        expect(result.output).toContain('does-not-exist');
        expect(result.output).toContain('Build output saved to');
        expect(result.output).not.toContain('Checking for changes');
      } finally {
        await rm(broken, { force: true });
      }
    },
    ONE_DEPLOY_TEST_MS,
  );
});
