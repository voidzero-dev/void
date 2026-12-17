import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';

const packageRoot = join(import.meta.dirname, '../..');
const cliEntry = join(packageRoot, 'dist/cli/cli.mjs');

it.each([
  {
    name: 'a repeated column',
    columns: ['title:string', 'title:text'],
    message: "Column 'title' was specified more than once.",
  },
  {
    name: 'the generated primary key',
    columns: ['id:integer'],
    message: "Void adds 'id' automatically. Remove 'id:integer'.",
  },
  {
    name: 'the generated creation timestamp',
    columns: ['created_at:text'],
    message: "Void adds 'created_at' automatically. Remove 'created_at:text'.",
  },
  {
    name: 'the generated update timestamp',
    columns: ['updated_at:text'],
    message: "Void adds 'updated_at' automatically. Remove 'updated_at:text'.",
  },
])('rejects $name before scaffolding', async ({ columns, message }) => {
  const root = createPackageFixtureDir(packageRoot, 'gen-model-cli-');
  try {
    writeFileSync(join(root, 'package.json'), '{"dependencies":{"zod":"*"}}\n');
    const result = await spawnAsync(
      process.execPath,
      [cliEntry, 'gen', 'model', 'posts', ...columns],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 10_000,
      },
    );

    expect(result.error).toBeUndefined();
    const output = result.stdout + result.stderr;
    expect(result.status, output).toBe(1);
    expect(output).toContain(message);
    expect(readdirSync(root)).toEqual(['package.json']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
