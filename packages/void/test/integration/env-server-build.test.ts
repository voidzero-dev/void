import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { envSchemaPlugin } from '../../src/plugin-env-schema.ts';

const packageRoot = join(import.meta.dirname, '../..');
const COMMONJS_SCHEMA = `const { defineEnv, string } = require('void/env');
const env = defineEnv({ SERVER_VALUE: string() });
`;
const ES_SCHEMA = `import { defineEnv, string } from 'void/env';
defineEnv({ SERVER_VALUE: string() });
`;

const roots: Array<string> = [];
const runtime = join(import.meta.dirname, '../../src/runtime');
const publicEnvUrl = pathToFileURL(join(runtime, 'env/public.ts')).href;
const runtimeEnvUrl = pathToFileURL(join(runtime, 'env/runtime.ts')).href;

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    roots.splice(0).map(async (root) => {
      await rm(root, { recursive: true, force: true });
    }),
  );
});

describe('production server environment', () => {
  it.each([undefined, 'https://build.example.com'])(
    'uses public build values at boot and during SSR (shell: %s)',
    async (shellValue) => {
      const root = await mkdtemp(join(tmpdir(), 'void-env-server-build-'));
      roots.push(root);
      vi.stubEnv('VITE_ORIGIN', shellValue);
      vi.stubEnv('SERVER_TOKEN', 'build-secret-must-not-be-bundled');
      await writeFile(join(root, 'package.json'), '{"type":"module"}');
      await writeFile(join(root, '.env'), 'VITE_ORIGIN=http://localhost:5173\n');
      await writeFile(
        join(root, 'env.ts'),
        `import { defineEnv, string } from ${JSON.stringify(publicEnvUrl)};
export default defineEnv({
  VITE_ORIGIN: string()${shellValue ? '' : ".default('https://default.example.com')"},
  SERVER_TOKEN: string(),
});`,
      );
      await writeFile(
        join(root, 'entry.ts'),
        `import './env.ts';
import { env, _validateEnvOnce } from ${JSON.stringify(publicEnvUrl)};
import { withRuntimeEnv } from ${JSON.stringify(runtimeEnvUrl)};
export async function render(values) {
  return withRuntimeEnv(values, async () => {
    const beforeBoot = env.VITE_ORIGIN;
    await _validateEnvOnce(values);
    return { beforeBoot, origin: env.VITE_ORIGIN, token: env.SERVER_TOKEN,
      hasOrigin: 'VITE_ORIGIN' in env, keys: Object.keys(env) };
  });
}`,
      );
      await build({
        root,
        configFile: false,
        logLevel: 'silent',
        plugins: [envSchemaPlugin(root, { schema: null })],
        build: {
          ssr: join(root, 'entry.ts'),
          outDir: join(root, 'dist'),
          rollupOptions: {
            external: ['cloudflare:workers'],
            output: { entryFileNames: 'entry.mjs' },
          },
        },
      });

      const entry = join(root, 'dist/entry.mjs');
      expect(await readFile(entry, 'utf8')).not.toContain('build-secret-must-not-be-bundled');
      const result = await spawnAsync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { render } from ${JSON.stringify(pathToFileURL(entry).href)};
console.log(JSON.stringify(await render({ SERVER_TOKEN: 'remote-secret' })));`,
        ],
        { encoding: 'utf8' },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        beforeBoot: shellValue ?? 'https://default.example.com',
        origin: shellValue ?? 'https://default.example.com',
        token: 'remote-secret',
        hasOrigin: true,
        keys: expect.arrayContaining(['SERVER_TOKEN', 'VITE_ORIGIN']),
      });

      const missingSecret = await spawnAsync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { render } from ${JSON.stringify(pathToFileURL(entry).href)};
await render({});`,
        ],
        { encoding: 'utf8' },
      );
      expect(missingSecret.status).not.toBe(0);
      expect(missingSecret.stderr).toContain('SERVER_TOKEN is required but missing');
    },
  );

  // A build loads env.js more than once, and Node keeps a CommonJS file by its path.
  it.each([
    ['env.js', { 'env.js': `${COMMONJS_SCHEMA}module.exports = env;\n` }],
    [
      'a file that env.js requires',
      { 'env.js': "module.exports = require('./schema.js');\n", 'schema.js': COMMONJS_SCHEMA },
    ],
    [
      'an ES module that env.js requires',
      { 'env.js': "require('./schema.mjs');\n", 'schema.mjs': ES_SCHEMA },
    ],
    [
      'a file that env.ts loads through createRequire()',
      {
        'env.ts': `import { createRequire } from 'node:module';
export default createRequire(import.meta.url)('./schema.cjs');
`,
        'schema.cjs': COMMONJS_SCHEMA,
      },
    ],
  ])(
    'rejects a server value in browser code with a CommonJS schema in %s',
    { timeout: 60_000 },
    async (_name, files) => {
      const root = await createPackageFixtureDir(packageRoot, 'void-env-commonjs-');
      roots.push(root);
      const app = {
        'package.json': '{ "name": "commonjs-app" }',
        'vite.config.mjs': `import { voidPlugin } from 'void';
export default { plugins: [voidPlugin()] };
`,
        'index.html': '<script type="module" src="/main.js"></script>',
        'main.js': `import { env } from 'void/env';
document.title = env.SERVER_VALUE;
`,
        ...files,
      };
      for (const [file, source] of Object.entries(app)) {
        await writeFile(join(root, file), source);
      }
      await mkdir(join(root, 'node_modules'));
      await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
      const built = await spawnAsync('vp', ['build'], { cwd: root, encoding: 'utf8' });
      expect(built.stdout + built.stderr).toContain(
        'Server-only env "SERVER_VALUE" referenced from client code',
      );
      expect(built.status).not.toBe(0);
    },
  );
});
