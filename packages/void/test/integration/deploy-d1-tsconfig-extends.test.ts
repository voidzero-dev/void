import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';

const packageRoot = join(import.meta.dirname, '../..');
let workspace: string;
let app: string;

beforeEach(async () => {
  // A monorepo-style app whose tsconfig extends a file above the app root.
  workspace = await createPackageFixtureDir(packageRoot, 'deploy-d1-tsconfig-');
  app = join(workspace, 'app');
  await mkdir(join(app, 'db'), { recursive: true });
  await mkdir(join(app, 'node_modules'));
  await symlink(packageRoot, join(app, 'node_modules/void'), 'junction');
  await writeFile(
    join(workspace, 'tsconfig.base.json'),
    JSON.stringify({ compilerOptions: { strict: true } }),
  );
  await writeFile(join(app, 'tsconfig.json'), JSON.stringify({ extends: '../tsconfig.base.json' }));
  await writeFile(join(app, 'package.json'), '{"type":"module"}');
  await writeFile(
    join(app, 'void.config.ts'),
    'export default { inference: { bindings: { db: true } } };',
  );
  await writeFile(
    join(app, 'db/schema.ts'),
    `import { integer, sqliteTable, text } from 'void/schema-d1';

export const posts = sqliteTable('posts', {
  id: integer('id').primaryKey(),
  title: text('title'),
});
`,
  );
  await mkdir(join(app, 'dist/server'), { recursive: true });
  await mkdir(join(app, 'dist/client'), { recursive: true });
  await writeFile(
    join(app, 'dist/server/index.js'),
    "export default { fetch() { return new Response('hello') } }",
  );
  await writeFile(
    join(app, 'dist/server/wrangler.json'),
    JSON.stringify({
      main: 'index.js',
      compatibility_date: '2026-10-08',
      compatibility_flags: ['nodejs_compat'],
    }),
  );
  await writeFile(join(app, 'dist/client/index.html'), '<h1>Hello</h1>');
});

afterEach(async () => await rm(workspace, { recursive: true, force: true }));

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
