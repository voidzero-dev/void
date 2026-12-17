import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';

const packageRoot = join(import.meta.dirname, '../..');
let workspace: string;
let app: string;

beforeEach(() => {
  // A monorepo-style app whose tsconfig extends a file above the app root.
  workspace = createPackageFixtureDir(packageRoot, 'deploy-d1-tsconfig-');
  app = join(workspace, 'app');
  mkdirSync(join(app, 'db'), { recursive: true });
  mkdirSync(join(app, 'node_modules'));
  symlinkSync(packageRoot, join(app, 'node_modules/void'), 'junction');
  writeFileSync(
    join(workspace, 'tsconfig.base.json'),
    JSON.stringify({ compilerOptions: { strict: true } }),
  );
  writeFileSync(join(app, 'tsconfig.json'), JSON.stringify({ extends: '../tsconfig.base.json' }));
  writeFileSync(join(app, 'package.json'), '{"type":"module"}');
  writeFileSync(
    join(app, 'void.config.ts'),
    'export default { inference: { bindings: { db: true } } };',
  );
  writeFileSync(
    join(app, 'db/schema.ts'),
    `import { integer, sqliteTable, text } from 'void/schema-d1';

export const posts = sqliteTable('posts', {
  id: integer('id').primaryKey(),
  title: text('title'),
});
`,
  );
  mkdirSync(join(app, 'dist/server'), { recursive: true });
  mkdirSync(join(app, 'dist/client'), { recursive: true });
  writeFileSync(
    join(app, 'dist/server/index.js'),
    "export default { fetch() { return new Response('hello') } }",
  );
  writeFileSync(
    join(app, 'dist/server/wrangler.json'),
    JSON.stringify({
      main: 'index.js',
      compatibility_date: '2026-10-08',
      compatibility_flags: ['nodejs_compat'],
    }),
  );
  writeFileSync(join(app, 'dist/client/index.html'), '<h1>Hello</h1>');
});

afterEach(() => rmSync(workspace, { recursive: true, force: true }));

it(
  'packages a D1 app without triggers whose tsconfig extends a file outside the app',
  { timeout: 120_000 },
  async () => {
    const generated = await spawnAsync(
      process.execPath,
      [join(packageRoot, 'dist/cli/cli.mjs'), 'db', 'generate'],
      { cwd: app, encoding: 'utf8', timeout: 60_000, env: { ...process.env, NO_COLOR: '1' } },
    );
    expect(generated.status, generated.stdout + generated.stderr).toBe(0);

    const { prepareDeployArtifact } = (await import(
      pathToFileURL(join(packageRoot, 'dist/deploy.mjs')).href
    )) as typeof import('void/deploy');
    const { artifact } = await prepareDeployArtifact(app);
    expect(artifact.manifest.bindings.d1).toEqual(['DB']);
  },
);
