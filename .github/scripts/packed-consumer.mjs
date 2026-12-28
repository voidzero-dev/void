import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire, findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path/posix';
import { fileURLToPath } from 'node:url';
import { collectBrowserDiagnostics } from '../../test/browser-helpers.ts';
import { startPackedRegistry } from './packed-registry.mjs';
import { packedServerUrl } from './packed-server.mjs';
import { readArchives } from './release-archives.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const suite = process.env.VOID_PACKED_SUITE ?? 'smoke';
assert(['smoke', 'full'].includes(suite), 'VOID_PACKED_SUITE must be smoke or full');
const full = suite === 'full';
const vitePlusVersion = JSON.parse(
  readFileSync(join(root, 'node_modules/vite-plus/package.json'), 'utf8'),
).version;
const vitePlusCoreVersion = JSON.parse(
  readFileSync(join(root, 'node_modules/vite/package.json'), 'utf8'),
).version;
const work = mkdtempSync(join(tmpdir(), 'void-packed-consumer-'));
const archiveDir = process.env.VOID_RELEASE_DIR || join(work, 'archives');
console.log(`Packed consumer artifacts: ${work}`);
console.log(`Packed consumer suite: ${suite}`);
const environment = { ...process.env, CI: 'true' };
for (const key of Object.keys(environment)) {
  if (/^(VOID_|VP_|CLOUDFLARE_|CF_|WRANGLER_|NPM_TOKEN$|NODE_AUTH_TOKEN$)/i.test(key)) {
    delete environment[key];
  }
}
const config = join(work, 'npmrc');
writeFileSync(config, 'audit=false\nfund=false\nengine-strict=true\n');
environment.npm_config_userconfig = config;
environment.NPM_CONFIG_USERCONFIG = config;
environment.PNPM_CONFIG_NPMRC_AUTH_FILE = config;
// Only share within one CI job. npm exec can reuse another checkout's create-void at the same version.
environment.npm_config_cache = environment.NPM_CONFIG_CACHE =
  process.env.VOID_PACKED_NPM_CACHE || join(work, 'npm-cache');
let commandNumber = 0;

function launch(command, args, cwd, env = environment) {
  const logPath = join(work, `command-${++commandNumber}.log`);
  const log = createWriteStream(logPath, { mode: 0o600 });
  const child = spawn(command, args, {
    cwd,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let tail = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk) => {
      log.write(chunk);
      tail = (tail + chunk.toString()).slice(-16_000);
    });
  }
  const completion = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      log.end();
      resolve(code);
    });
  });
  return {
    child,
    completion,
    logPath,
    failure() {
      return `${command} ${args.join(' ')} failed; ${logPath}\n${tail}`;
    },
    output() {
      return tail;
    },
    async stop() {
      if (child.exitCode === null) {
        try {
          if (child.pid !== undefined) {
            process.kill(-child.pid, 'SIGTERM');
          }
        } catch {
          /* already exited */
        }
        const force = setTimeout(() => {
          try {
            if (child.pid !== undefined) {
              process.kill(-child.pid, 'SIGKILL');
            }
          } catch {
            /* already exited */
          }
        }, 5000);
        await completion.finally(() => clearTimeout(force));
      }
    },
  };
}

async function run(command, args, cwd, env = environment) {
  const task = launch(command, args, cwd, env);
  const timeout = setTimeout(() => {
    void task.stop();
  }, 300_000);
  try {
    const code = await task.completion;
    assert.equal(code, 0, task.failure());
  } finally {
    clearTimeout(timeout);
    await task.stop();
  }
}

/** The manifest of the copy of Hono that a module at `from` imports. */
function honoManifest(from) {
  return String(realpathSync(findPackageJSON('hono', from)));
}

/** Requests the route in `honoRoute` from a running server. */
async function checkHonoRoute(base, failure) {
  const response = await fetch(`${base}/api/hono?name=packed`, { headers: { cookie: 'seen=1' } });
  const body = await response.text();
  assert.equal(response.status, 200, `${body}\n${failure()}`);
  assert.deepEqual(JSON.parse(body), { name: 'packed', seen: '1', route: '/api/hono' });
}

const packages = readArchives(archiveDir, !process.env.VOID_RELEASE_DIR);
const registry = await startPackedRegistry(packages);
// Packed tests must install new local builds, even when the matching npm release
// is less than a day old. Keep this policy inside the temporary fixture config.
environment.XDG_CONFIG_HOME = join(work, 'config');
const pnpmConfigDirectory = join(environment.XDG_CONFIG_HOME, 'pnpm');
mkdirSync(pnpmConfigDirectory, { recursive: true });
writeFileSync(
  join(pnpmConfigDirectory, 'config.yaml'),
  `registries:\n  default: ${registry.origin}\nminimumReleaseAge: 0\n`,
);
environment.npm_config_registry = registry.origin;
environment.NPM_CONFIG_REGISTRY = registry.origin;
environment.PNPM_CONFIG_REGISTRY = registry.origin;
const version = packages.find((pkg) => pkg.manifest.name === 'void').manifest.version;
const managers = process.env.VOID_PACKED_PM ? [process.env.VOID_PACKED_PM] : ['npm', 'pnpm'];
assert(managers.every((manager) => ['npm', 'pnpm'].includes(manager)));
const frameworks = process.env.VOID_PACKED_FRAMEWORK
  ? [process.env.VOID_PACKED_FRAMEWORK]
  : full
    ? ['react', 'vue', 'svelte', 'solid']
    : ['react'];
assert(frameworks.every((framework) => ['react', 'vue', 'svelte', 'solid'].includes(framework)));
const pages = {
  react: `import { useState } from 'react';
import { Link } from '@void/react';
export default function Page({ message }: { message: string }) {
  const [count, setCount] = useState(0);
  return <><h1>{message}</h1><button onClick={() => setCount(count + 1)}>Count {count}</button><Link href="/next">Next page</Link></>;
}`,
  vue: `<script setup lang="ts">
import { ref } from 'vue';
import { Link } from '@void/vue';
defineProps<{ message: string }>();
const count = ref(0);
</script><template><h1>{{ message }}</h1><button @click="count++">Count {{ count }}</button><Link href="/next">Next page</Link></template>`,
  svelte: `<script lang="ts">
import { Link } from '@void/svelte';
let { message }: { message: string } = $props();
let count = $state(0);
</script><h1>{message}</h1><button onclick={() => count++}>Count {count}</button><Link href="/next">Next page</Link>`,
  solid: `import { createSignal } from 'solid-js';
import { Link } from '@void/solid';
export default function Page(props: { message: string }) {
  const [count, setCount] = createSignal(0);
  return <><h1>{props.message}</h1><button onClick={() => setCount(count() + 1)}>Count {count()}</button><Link href="/next">Next page</Link></>;
}`,
};
// An app passes Void's context to Hono's helpers and puts Hono's middleware in front of Void's
// handlers, so both must use one copy of Hono. routePath(c) reads the route through a symbol
// that each copy of Hono creates for itself. With a second copy a Worker answers 500, also
// when both copies are the same release and the type check passes.
const honoRoute = `import { getCookie } from 'hono/cookie';
import { routePath } from 'hono/route';
import { validator } from 'hono/validator';
import { defineHandler, defineMiddleware } from 'void';
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Assert<T extends true> = T;
const passThrough = defineMiddleware(async (_c, next) => { await next(); });
const query = validator('query', (value) => ({ name: String(value.name) }));
const leaf = defineHandler.withValidator({})((c) => ({ name: c.req.query('name') ?? null, seen: getCookie(c, 'seen') ?? null, route: routePath(c) }));
export const GET = defineHandler(passThrough, query, leaf);
// Hono's validator must not make defineHandler() forget the types of the handler after it.
export type KeepsLeaf = Assert<Equal<typeof GET, typeof leaf>>;
`;

let browser;
const failures = [];
try {
  if (full) {
    const { chromium } = await import('playwright');
    browser = await chromium.launch({ headless: true });
  }
  for (const manager of managers) {
    for (const framework of frameworks) {
      const label = `${manager}-${framework}`;
      try {
        const fixture = join(work, label);
        console.log(`Checking packed ${label}: create-void and interactive init`);
        await run(
          process.execPath,
          [join(root, '.github/scripts/packed-init.mjs'), fixture, framework, manager, version],
          work,
        );
        const agentInstructions = readFileSync(join(fixture, 'AGENTS.md'), 'utf8');
        assert.equal(agentInstructions.match(/^- /gm)?.length, 2);
        assert(agentInstructions.includes('node_modules/void/docs/'));
        assert(existsSync(join(fixture, 'node_modules/void/docs/guide/quickstart.md')));
        assert(
          existsSync(join(fixture, '.git')),
          'Init should initialize the accepted Git repository',
        );
        assert.notEqual(
          spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: fixture }).status,
          0,
          'Init must not create an initial commit automatically',
        );
        assert.equal(
          execFileSync('git', ['ls-files'], { cwd: fixture, encoding: 'utf8' }),
          '',
          'Init must not stage files automatically',
        );
        assert.deepEqual(
          execFileSync(
            'git',
            [
              'check-ignore',
              'node_modules/dependency',
              '.env',
              '.env.local',
              '.env.production',
              '.env.example',
            ],
            {
              cwd: fixture,
              encoding: 'utf8',
            },
          )
            .trim()
            .split('\n'),
          ['node_modules/dependency', '.env', '.env.local', '.env.production', '.env.example'],
          'Init must ignore local environment files',
        );
        writeFileSync(
          join(fixture, '.npmrc'),
          `registry=${registry.origin}\nengine-strict=true\n${manager === 'pnpm' ? 'strict-peer-dependencies=true\n' : ''}audit=false\nfund=false\n`,
        );
        const cli = join(fixture, 'node_modules/void/dist/cli/cli.mjs');
        await run(process.execPath, [cli, '--help'], fixture);
        await run(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            "import assert from 'node:assert/strict'; import { ImageResponse, OgImageResponse } from 'void/image'; assert(ImageResponse && OgImageResponse); await assert.rejects(import('void/og')); await assert.rejects(import('@void/image'));",
          ],
          fixture,
        );
        if (full && framework === 'react') {
          await run(
            manager,
            manager === 'npm'
              ? ['install', '--save-dev', `@void/md@${version}`]
              : ['add', '-D', `@void/md@${version}`],
            fixture,
          );
          writeFileSync(
            join(fixture, 'pages/markdown.md'),
            '# Packed Markdown\n\nThe installed Markdown package renders this page.\n',
          );
          const viteConfig = join(fixture, 'vite.config.ts');
          writeFileSync(
            viteConfig,
            `import { voidMarkdown } from '@void/md/plugin';\n` +
              readFileSync(viteConfig, 'utf8').replace(
                /plugins:\s*\[/,
                'plugins: [voidMarkdown(),',
              ),
          );
        }
        const manifest = JSON.parse(readFileSync(join(fixture, 'package.json'), 'utf8'));
        assert.equal(manifest.devDependencies['@cloudflare/oxlint-config'], '^0.3.0');
        assert.equal(
          manifest.devDependencies['vite-plus'],
          vitePlusVersion,
          'Vite+ init must match the tested workspace toolchain',
        );
        assert.equal(
          manifest.devDependencies.vite,
          `npm:@voidzero-dev/vite-plus-core@${vitePlusCoreVersion}`,
          'Vite+ init must use the matching core alias',
        );
        const installedVitePlus = JSON.parse(
          readFileSync(join(fixture, 'node_modules/vite-plus/package.json'), 'utf8'),
        );
        assert.equal(installedVitePlus.name, 'vite-plus');
        assert.equal(
          installedVitePlus.version,
          vitePlusVersion,
          'The consumer must use the tested Vite+ release',
        );
        const installedCore = JSON.parse(
          readFileSync(join(fixture, 'node_modules/vite/package.json'), 'utf8'),
        );
        assert.equal(installedCore.version, vitePlusCoreVersion);
        assert.equal(
          installedVitePlus.dependencies.vite,
          `npm:@voidzero-dev/vite-plus-core@${installedCore.version}`,
          'The installed CLI and core must belong to the same toolchain release',
        );
        assert.equal(
          JSON.parse(readFileSync(join(fixture, 'node_modules/void/package.json'), 'utf8')).version,
          version,
        );
        if (framework === 'react') {
          // A standalone Workflow can be the only Void import in a worker project.
          writeFileSync(
            join(fixture, 'workflow.mts'),
            `import type { Workflow } from 'void/cloudflare';
import { defineWorkflow } from 'void/workflows';
const job = defineWorkflow<{ id: string }>({
  async run(event, step, { env }) { return step.do('lookup', () => env.KV.get(event.payload.id)); },
});
void job.createBatch({ count: 2, params: { id: '1' } });
declare const receiver: Workflow<{ id: string; recipient: string }>;
// @ts-expect-error The receiver also requires a recipient.
void job.create(receiver, { params: { id: '1' } });
export default job;`,
          );
          await run(
            process.execPath,
            [
              join(fixture, 'node_modules/typescript/bin/tsc'),
              '--ignoreConfig',
              '--noEmit',
              '--strict',
              '--module',
              'NodeNext',
              '--target',
              'ES2022',
              '--lib',
              'ES2022,DOM',
              '--typeRoots',
              './no-ambient-types',
              'workflow.mts',
            ],
            fixture,
          );
          rmSync(join(fixture, 'workflow.mts'));
        }
        await run(process.execPath, [cli, 'prepare'], fixture);
        await run(manager, manager === 'npm' ? ['ci'] : ['install', '--frozen-lockfile'], fixture);
        const vite = join(fixture, 'node_modules/vite-plus/bin/vp');
        await run(process.execPath, [vite, 'lint'], fixture);
        // The app's config loads Void's lint plugin from the installed package.
        const unimported = join(fixture, 'src/unimported.ts');
        mkdirSync(join(fixture, 'src'), { recursive: true });
        writeFileSync(unimported, 'export const read = (kv: KVNamespace) => kv.get("key");\n');
        await launch(process.execPath, [vite, 'lint', '--fix'], fixture).completion;
        assert.match(
          readFileSync(unimported, 'utf8'),
          /^import type \{ KVNamespace \} from 'void\/cloudflare';/,
        );
        rmSync(unimported);
        const extension = framework === 'vue' ? 'vue' : framework === 'svelte' ? 'svelte' : 'tsx';
        writeFileSync(join(fixture, `pages/index.${extension}`), pages[framework]);
        writeFileSync(join(fixture, `pages/next.${extension}`), pages[framework]);
        writeFileSync(
          join(fixture, 'pages/index.server.ts'),
          `import { defineHandler } from 'void';\nexport const loader = defineHandler(() => ({ message: 'Packed ${label}' }));\n`,
        );
        writeFileSync(
          join(fixture, 'pages/next.server.ts'),
          `import { defineHandler, matchPage, type MatchPageOptions, type PageMatch } from 'void';
export const loader = defineHandler(() => {
  const options: MatchPageOptions = {};
  const page: PageMatch | null = matchPage('/next', options);
  if (page?.pattern !== '/next') throw new Error('Expected /next to match a packed page');
  return { message: 'Next ${label}' };
});
`,
        );
        mkdirSync(join(fixture, 'routes/api'), { recursive: true });
        writeFileSync(
          join(fixture, 'routes/api/packed.ts'),
          `import { defineHandler } from 'void';\nimport { kv } from 'void/kv';\nexport const GET = defineHandler(async () => { await kv.put('packed', 'ok'); return { value: await kv.get('packed') }; });\n`,
        );
        // void/email pulls a CommonJS dependency into the Worker; only an installed package shows whether dev serves it.
        writeFileSync(
          join(fixture, 'routes/api/packed-email.ts'),
          `import { defineHandler } from 'void';\nimport { sendEmail } from 'void/email';\nexport const GET = defineHandler(async () => { return sendEmail({ from: 'packed@example.com', to: 'inbox@example.com', subject: 'Packed', text: 'ok' }); });\n`,
        );
        writeFileSync(join(fixture, 'routes/api/hono.ts'), honoRoute);
        mkdirSync(join(fixture, 'public'), { recursive: true });
        writeFileSync(join(fixture, 'public/packed.txt'), label);
        await run(process.execPath, [vite, 'build'], fixture);
        if (framework === 'svelte') {
          const adapter = join(fixture, 'node_modules/@void/svelte');
          const manifest = JSON.parse(readFileSync(join(adapter, 'package.json'), 'utf8'));
          const rootExport = manifest.exports['.'];
          assert.equal(Object.keys(rootExport)[0], 'types');
          mkdirSync(join(fixture, 'src'), { recursive: true });
          const probe = join(fixture, 'src/packed-svelte-root.mts');
          writeFileSync(
            probe,
            `import { Form, Link } from '@void/svelte';
import type { ComponentProps } from 'svelte';
// @ts-expect-error Form requires a model
export const missingForm: ComponentProps<typeof Form> = {};
// @ts-expect-error Link href excludes numbers
export const wrongHref: ComponentProps<typeof Link>['href'] = 123;
export const href: ComponentProps<typeof Link>['href'] = '/';
`,
          );
          const require = createRequire(join(root, 'packages/svelte/package.json'));
          const ts = createRequire(require.resolve('svelte2tsx'))('typescript');
          const program = ts.createProgram([probe], {
            module: ts.ModuleKind.Node16,
            target: ts.ScriptTarget.ES2022,
            strict: true,
            customConditions: ['svelte'],
          });
          const directory = realpathSync(adapter);
          assert(program.getSourceFile(join(directory, rootExport.types)));
          for (const file of program.getSourceFiles()) {
            if (file.fileName.startsWith(directory + '/')) {
              assert(file.isDeclarationFile, file.fileName);
            } else if (file.fileName !== probe) {
              continue;
            }
            const errors = program.getSemanticDiagnostics(file);
            assert.equal(
              errors.length,
              0,
              errors
                .map((error) => String(ts.flattenDiagnosticMessageText(error.messageText, '\n')))
                .join('\n'),
            );
          }
        }
        await run(
          process.execPath,
          [
            join(fixture, 'node_modules/typescript/bin/tsc'),
            '--noEmit',
            ...(framework === 'svelte' ? ['--customConditions', 'svelte'] : []),
          ],
          fixture,
        );
        // Vitest loads the app's Vite config, Void's plugin included, and runs the tests in
        // Node.js. The test from docs/guide/testing.md replaces the KV module it uses.
        mkdirSync(join(fixture, 'src'), { recursive: true });
        writeFileSync(
          join(fixture, 'src/visits.ts'),
          `import { kv } from 'void/kv';\nexport async function countVisit(): Promise<number> {\n  const visits = ((await kv.get<number>('visits')) ?? 0) + 1;\n  await kv.put('visits', visits);\n  return visits;\n}\n`,
        );
        writeFileSync(
          join(fixture, 'src/visits.test.ts'),
          `import { expect, it, vi } from 'vite-plus/test';\nimport { loader } from '../pages/index.server';\nimport { countVisit } from './visits';\nvi.mock('void/kv', () => {\n  const values = new Map<string, unknown>();\n  return { kv: { get: async (key: string) => values.get(key) ?? null, put: async (key: string, value: unknown) => { values.set(key, value); } } };\n});\nit('counts visits', async () => {\n  await countVisit();\n  expect(await countVisit()).toBe(2);\n});\nit('imports a page loader', () => {\n  expect(loader).toBeTypeOf('function');\n});\n`,
        );
        await run(process.execPath, [vite, 'test', 'run'], fixture);
        rmSync(join(fixture, 'src/visits.ts'));
        rmSync(join(fixture, 'src/visits.test.ts'));
        // The installed package must find and verify every bundled runtime artifact.
        await run(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            `import assert from 'node:assert/strict';
import { findPackageJSON } from 'node:module';
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const voidEntry = import.meta.resolve('void');
const manifest = (name, from) => pathToFileURL(realpathSync(findPackageJSON(name, from))).href;
const miniflare = manifest('miniflare', voidEntry);
const workerd = manifest('workerd', miniflare);
// Void talks to Cloudflare over fetch, so the cf CLI is not installed.
assert.throws(() => findPackageJSON('cf', voidEntry), { code: 'ERR_MODULE_NOT_FOUND' });
for (const name of ['@cloudflare/vite-plugin']) {
  const tool = manifest(name, voidEntry);
  const types = manifest('@cloudflare/runtime-types', tool);
  assert.equal(types, manifest('@cloudflare/runtime-types', voidEntry), name + ' installs a second @cloudflare/runtime-types');
  assert.equal(manifest('miniflare', tool), miniflare, name + ' installs a second Miniflare');
  assert.equal(manifest('miniflare', types), miniflare, name + ' runtime types install a second Miniflare');
  assert.equal(manifest('workerd', types), workerd, name + ' runtime types install a second workerd');
  for (const shared of ['@cloudflare/config', '@cloudflare/build-output-utils']) {
    assert.equal(manifest(shared, tool), manifest(shared, voidEntry), name + ' installs a second ' + shared);
  }
}
const manifestPath = findPackageJSON('@void/platform', voidEntry);
const entry = JSON.parse(readFileSync(manifestPath, 'utf8')).exports['./installer'].import;
const { resolvePlatformRuntime } = await import(new URL(entry, pathToFileURL(manifestPath)));
const runtime = resolvePlatformRuntime();
if (runtime.manifest.platformVersion !== ${JSON.stringify(version)}) throw new Error('Runtime version mismatch');`,
          ],
          fixture,
        );
        for (const mode of full ? ['dev', 'preview'] : ['dev']) {
          const task = launch(
            process.execPath,
            [vite, mode, '--host', '127.0.0.1', '--port', '0', '--strictPort'],
            fixture,
          );
          try {
            const deadline = Date.now() + 90_000;
            let base;
            let response;
            while (Date.now() < deadline) {
              if (task.child.exitCode !== null) {
                throw new Error(task.failure());
              }
              // Let Vite bind port 0 and report the actual port. Reserving then
              // releasing an ephemeral port lets workerd's RPC listener claim
              // it during config loading; probing it sends HTTP to that RPC.
              base ??= packedServerUrl(task.output());
              if (base) {
                try {
                  response = await fetch(base, { signal: AbortSignal.timeout(2000) });
                  if (response.ok) {
                    break;
                  }
                } catch {
                  /* server is starting */
                }
              }
              await new Promise((resolve) => {
                setTimeout(resolve, 200);
              });
            }
            assert(response?.ok, task.failure());
            assert((await response.text()).includes(`Packed ${label}`));
            assert.equal(await (await fetch(`${base}/packed.txt`)).text(), label);
            const apiResponse = await fetch(`${base}/api/packed`);
            const apiBody = await apiResponse.text();
            assert.equal(apiResponse.status, 200, `${apiBody}\n${task.failure()}`);
            assert.deepEqual(JSON.parse(apiBody), { value: 'ok' });
            const emailResponse = await fetch(`${base}/api/packed-email`);
            const emailBody = await emailResponse.text();
            assert.equal(emailResponse.status, 200, `${emailBody}\n${task.failure()}`);
            // Preview runs the built Worker: no dev inbox and no send binding.
            const email = JSON.parse(emailBody);
            if (mode === 'dev') {
              assert.equal(email.ok, true, emailBody);
            } else {
              assert.equal(email.error?.code, 'BINDING_MISSING', emailBody);
            }
            // The Worker bundles Hono, so this is where a second copy breaks its helpers.
            await checkHonoRoute(base, () => task.failure());
            if (full && framework === 'react') {
              const markdown = await fetch(`${base}/markdown`);
              assert.equal(markdown.status, 200, task.failure());
              assert((await markdown.text()).includes('Packed Markdown'));
            }
            if (!browser) {
              continue;
            }
            const page = await browser.newPage();
            const diagnostics = collectBrowserDiagnostics(page);
            try {
              await page.goto(base);
              // SSR makes the button visible before the client has attached
              // its event handlers. Verify hydration before testing clicks.
              await page.locator('#app[data-hydrated="true"]').waitFor();
              await page.getByRole('button', { name: 'Count 0', exact: true }).click();
              await page.getByRole('button', { name: 'Count 1', exact: true }).waitFor();
              await page.evaluate(() => {
                window.__packedNavigation = 'preserved';
              });
              await page.getByRole('link', { name: 'Next page', exact: true }).click();
              await page.getByRole('heading', { name: `Next ${label}`, exact: true }).waitFor();
              assert.equal(
                await page.evaluate(
                  () =>
                    /** @type {Window & { __packedNavigation?: string }} */ (window)
                      .__packedNavigation,
                ),
                'preserved',
                'Link navigation must preserve the document',
              );
            } catch (error) {
              throw new Error(
                `Packed ${label} ${mode} browser verification failed:\n${String(error.stack ?? error)}\n${diagnostics()}`,
                { cause: error },
              );
            } finally {
              await page.close();
            }
          } finally {
            await task.stop();
          }
        }
        if (framework === 'react') {
          // The Node target bundles the installed void into its build, so a ValidationError from
          // void/handler is the class that page actions check, as in dev.
          await run(manager, [manager === 'npm' ? 'install' : 'add', '@hono/node-server'], fixture);
          writeFileSync(
            join(fixture, 'void.config.ts'),
            "import { defineConfig } from 'void/config';\nexport default defineConfig({ target: 'node' });\n",
          );
          // KV and email are Cloudflare bindings.
          rmSync(join(fixture, 'routes'), { recursive: true });
          writeFileSync(
            join(fixture, 'pages/form.tsx'),
            'export default function Form() {\n  return <h1>Form</h1>;\n}\n',
          );
          writeFileSync(
            join(fixture, 'pages/form.server.ts'),
            "import { defineHandler, ValidationError } from 'void/handler';\nexport const action = defineHandler(() => {\n  throw new ValidationError({ email: 'Email already taken' });\n});\n",
          );
          mkdirSync(join(fixture, 'routes/api'), { recursive: true });
          writeFileSync(join(fixture, 'routes/api/hono.ts'), honoRoute);
          // The starter installs Hono 5. An app that stays on Hono 4 must keep working, and
          // installing it must move Void to that copy: Hono is Void's peer dependency.
          for (const major of ['5', '4']) {
            if (major === '4') {
              await run(manager, [manager === 'npm' ? 'install' : 'add', 'hono@4'], fixture);
            }
            const hono = honoManifest(join(fixture, 'package.json'));
            const installed = String(JSON.parse(readFileSync(hono, 'utf8')).version);
            assert.equal(
              installed.split('.')[0],
              major,
              `Expected Hono ${major}, found ${installed}`,
            );
            // Compare the files: the Node.js server leaves Hono to the app's node_modules, so
            // the request below still succeeds with a second copy for Void.
            assert.equal(
              honoManifest(realpathSync(join(fixture, 'node_modules/void/package.json'))),
              hono,
              'Void must use the app’s copy of Hono',
            );
            await run(process.execPath, [vite, 'build'], fixture);
            await run(
              process.execPath,
              [join(fixture, 'node_modules/typescript/bin/tsc'), '--noEmit'],
              fixture,
            );
            const task = launch(
              process.execPath,
              [vite, 'preview', '--host', '127.0.0.1', '--port', '0', '--strictPort'],
              fixture,
            );
            try {
              const deadline = Date.now() + 60_000;
              let base;
              while (!base && Date.now() < deadline) {
                if (task.child.exitCode !== null) {
                  throw new Error(task.failure());
                }
                base = packedServerUrl(task.output());
                await new Promise((resolve) => {
                  setTimeout(resolve, 200);
                });
              }
              assert(base, task.failure());
              const response = await fetch(`${base}/form`, {
                method: 'POST',
                headers: { accept: 'text/html' },
                body: new URLSearchParams({ email: 'taken@example.com' }),
              });
              const body = await response.text();
              assert.equal(response.status, 200, `${body}\n${task.failure()}`);
              assert(body.includes('Email already taken'), body);
              await checkHonoRoute(base, () => `Hono ${installed}: ${task.failure()}`);
            } finally {
              await task.stop();
            }
          }
        }
        console.log(
          `Passed packed ${label} (${suite}): init, frozen install, Vite+ build/typecheck/test, assets, KV, email, Hono helpers, runtime integrity${full ? ', dev/preview, hydration/navigation' : ', dev HTTP'}${framework === 'react' ? ', Node target on Hono 5 and 4' : ''}`,
        );
      } catch (error) {
        failures.push({ fixture: label, error: String(error.stack ?? error) });
        console.error(`Failed packed ${label}: ${String(error.stack ?? error)}`);
      }
    }
  }
} finally {
  await browser?.close();
  await registry.close();
}
if (failures.length) {
  const path = join(work, 'failures.json');
  writeFileSync(path, JSON.stringify(failures, null, 2), { mode: 0o600 });
  throw new Error(
    `${failures.length} packed consumer fixture(s) failed. Full diagnostics: ${path}`,
  );
}
console.log(`Packed consumer acceptance passed. Logs and fixtures: ${work}`);
