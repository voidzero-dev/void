import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import {
  findWorkerdUnsupportedFeatures,
  writeWorkerdOutput,
} from '../../src/plugin-workerd-target.ts';
import type { WorkerdTargetFacts } from '../../src/plugin-workerd-target.ts';

const supported: WorkerdTargetFacts = {
  framework: undefined,
  output: undefined,
  usesDatabase: false,
  hasDatabaseDirectory: false,
  dialect: 'sqlite',
  authEnabled: false,
  usesEmail: false,
  hasInboundEmail: false,
  requiredServerEnvKeys: [],
};

describe('findWorkerdUnsupportedFeatures', () => {
  it('accepts an app of API routes, pages, Durable Objects, KV and R2', () => {
    expect(findWorkerdUnsupportedFeatures(supported)).toEqual([]);
    expect(findWorkerdUnsupportedFeatures({ ...supported, output: 'server' })).toEqual([]);
  });

  it.each<[string, Partial<WorkerdTargetFacts>, string]>([
    [
      'void/db',
      { usesDatabase: true },
      `db: void/db requires target: "cloudflare". It is not available with target: 'workerd'.`,
    ],
    [
      'a db/ directory',
      { hasDatabaseDirectory: true },
      `db: db/ requires target: "cloudflare". It is not available with target: 'workerd'.`,
    ],
    [
      'void/db with a schema',
      { usesDatabase: true, hasDatabaseDirectory: true },
      `db: void/db and db/ require target: "cloudflare". They are not available with target: 'workerd'.`,
    ],
    [
      'PostgreSQL',
      { dialect: 'postgresql' },
      `db: a PostgreSQL database requires target: "cloudflare". It is not available with target: 'workerd'.`,
    ],
    [
      'MySQL with void/db and a schema',
      { usesDatabase: true, hasDatabaseDirectory: true, dialect: 'mysql' },
      `db: void/db, db/, and a MySQL database require target: "cloudflare". They are not available with target: 'workerd'.`,
    ],
    [
      'void/auth',
      { authEnabled: true },
      `auth: Void-managed auth (void/auth) requires target: "cloudflare". It is not available with target: 'workerd'.`,
    ],
    [
      'void/email',
      { usesEmail: true },
      `email: void/email requires target: "cloudflare". It is not available with target: 'workerd'.`,
    ],
    [
      'inbound email handlers',
      { usesEmail: true, hasInboundEmail: true },
      `email: void/email and inbound email handlers (email/) require target: "cloudflare". They are not available with target: 'workerd'.`,
    ],
    [
      'required server values',
      { requiredServerEnvKeys: ['API_TOKEN', 'SESSION_KEY'] },
      `env: required server values in env.ts (API_TOKEN, SESSION_KEY) require target: "cloudflare". They are not available with target: 'workerd'.`,
    ],
    [
      'a framework app',
      { framework: 'sveltekit' },
      `framework: framework adapter mode (sveltekit) requires target: "cloudflare". It is not available with target: 'workerd'.`,
    ],
    [
      'static output',
      { output: 'static' },
      `static: output: "static" requires target: "cloudflare", "node", "bun" or "deno". It is not available with target: 'workerd'.`,
    ],
  ])('refuses %s', (_title, facts, message) => {
    expect(findWorkerdUnsupportedFeatures({ ...supported, ...facts })).toEqual([message]);
  });

  it('reports every unsupported feature of an app', () => {
    const problems = findWorkerdUnsupportedFeatures({
      framework: 'astro',
      output: 'static',
      usesDatabase: true,
      hasDatabaseDirectory: false,
      dialect: 'sqlite',
      authEnabled: true,
      usesEmail: true,
      hasInboundEmail: false,
      requiredServerEnvKeys: ['API_TOKEN'],
    });
    expect(problems.map((problem) => problem.slice(0, problem.indexOf(':')))).toEqual([
      'framework',
      'static',
      'db',
      'auth',
      'email',
      'env',
    ]);
    for (const problem of problems) {
      expect(problem).toMatch(/not available with target: 'workerd'\.$/);
    }
  });
});

describe('writeWorkerdOutput', () => {
  const roots: Array<string> = [];
  afterEach(() =>
    roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })),
  );

  const builtConfig = {
    name: 'app',
    main: 'index.js',
    compatibility_date: '2026-03-24',
    no_bundle: true,
    rules: [{ type: 'ESModule', globs: ['**/*.js', '**/*.mjs'] }],
    assets: { binding: 'ASSETS', directory: '../client' },
  };

  function write(path: string, content: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }

  /** An app root with a finished build in `dist/`. */
  function createBuild(config: Record<string, unknown> = builtConfig) {
    const root = mkdtempSync(join(tmpdir(), 'void-workerd-output-'));
    roots.push(root);
    const workerDir = join(root, 'dist/ssr');
    const clientDir = join(root, 'dist/client');
    write(join(workerDir, 'wrangler.json'), JSON.stringify(config));
    write(join(workerDir, 'index.js'), 'export default {};');
    write(join(workerDir, 'index.js.map'), '{}');
    write(join(workerDir, 'assets/chunk-abc.js'), 'export const chunk = 1;');
    write(join(workerDir, '.vite/manifest.json'), '{}');
    write(join(clientDir, '_headers'), '/assets/*\n  Cache-Control: public\n');
    write(join(clientDir, 'hello.txt'), 'hello');
    write(join(clientDir, '.vite/manifest.json'), '{"client":true}');
    write(join(clientDir, 'assets/pages-client-abc.js'), 'console.log(1);');
    return { root, workerDir, clientDir, output: join(root, '.void/workerd') };
  }

  /** Every file below `dir`, as sorted paths relative to it. */
  function files(dir: string): Array<string> {
    return readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) =>
        join(entry.parentPath, entry.name)
          .slice(dir.length + 1)
          .replaceAll('\\', '/'),
      )
      .sort();
  }

  it('writes the config, the Worker modules and the assets as separate entries', () => {
    const build = createBuild();
    writeWorkerdOutput(build.root, build);

    expect(readdirSync(build.output).sort()).toEqual(['assets', 'worker', 'wrangler.json']);
    expect(JSON.parse(readFileSync(join(build.output, 'wrangler.json'), 'utf8'))).toEqual({
      name: 'app',
      main: 'worker/index.js',
      compatibility_date: '2026-03-24',
      no_bundle: true,
      assets: { binding: 'ASSETS', directory: 'assets' },
    });
    // The build's own config and Vite's manifest are not Worker modules.
    expect(files(join(build.output, 'worker'))).toEqual([
      'assets/chunk-abc.js',
      'index.js',
      'index.js.map',
    ]);
    // The client build is copied whole, with the generated `_headers`.
    expect(files(join(build.output, 'assets'))).toEqual([
      '.vite/manifest.json',
      '_headers',
      'assets/pages-client-abc.js',
      'hello.txt',
    ]);
    expect(readFileSync(join(build.output, 'assets/hello.txt'), 'utf8')).toBe('hello');
  });

  it('leaves the build it reads unchanged', () => {
    const build = createBuild();
    const before = files(join(build.root, 'dist'));
    writeWorkerdOutput(build.root, build);
    expect(files(join(build.root, 'dist'))).toEqual(before);
    expect(JSON.parse(readFileSync(join(build.workerDir, 'wrangler.json'), 'utf8'))).toEqual(
      builtConfig,
    );
  });

  it('replaces its three entries on a rebuild and keeps the state workerd wrote', () => {
    const build = createBuild();
    writeWorkerdOutput(build.root, build);
    const state = join(build.output, '.wrangler/state/workerd/kv/KVNamespace/metadata.sqlite');
    write(state, 'stored data');
    write(join(build.output, 'notes.txt'), 'kept');

    // The next build has other chunk names and no longer has `hello.txt`.
    rmSync(join(build.workerDir, 'assets/chunk-abc.js'));
    write(join(build.workerDir, 'assets/chunk-def.js'), 'export const chunk = 2;');
    rmSync(join(build.clientDir, 'hello.txt'));
    write(join(build.clientDir, 'bye.txt'), 'bye');
    write(
      join(build.workerDir, 'wrangler.json'),
      JSON.stringify({ ...builtConfig, compatibility_date: '2026-04-01' }),
    );
    writeWorkerdOutput(build.root, build);

    expect(files(join(build.output, 'worker'))).toEqual([
      'assets/chunk-def.js',
      'index.js',
      'index.js.map',
    ]);
    expect(files(join(build.output, 'assets'))).toEqual([
      '.vite/manifest.json',
      '_headers',
      'assets/pages-client-abc.js',
      'bye.txt',
    ]);
    expect(
      JSON.parse(readFileSync(join(build.output, 'wrangler.json'), 'utf8')).compatibility_date,
    ).toBe('2026-04-01');
    expect(readFileSync(state, 'utf8')).toBe('stored data');
    expect(readFileSync(join(build.output, 'notes.txt'), 'utf8')).toBe('kept');
  });

  it('keeps the previous output when the config has a field it cannot write', () => {
    const build = createBuild();
    writeWorkerdOutput(build.root, build);
    const before = files(build.output);

    write(join(build.workerDir, 'assets/chunk-def.js'), 'export const chunk = 2;');
    write(
      join(build.workerDir, 'wrangler.json'),
      JSON.stringify({ ...builtConfig, triggers: { crons: ['* * * * *'] } }),
    );
    expect(() => writeWorkerdOutput(build.root, build)).toThrow(
      `workerd: the Worker config field "triggers" requires target: "cloudflare". It is not available with target: 'workerd'.`,
    );
    expect(files(build.output)).toEqual(before);
  });

  it('writes nothing for a first build whose config has a field it cannot write', () => {
    const build = createBuild({ ...builtConfig, d1_databases: [{ binding: 'DB' }] });
    expect(() => writeWorkerdOutput(build.root, build)).toThrow('"d1_databases"');
    expect(existsSync(build.output)).toBe(false);
  });

  it('creates an empty assets directory for an app without a client build', () => {
    const build = createBuild();
    rmSync(build.clientDir, { recursive: true });
    writeWorkerdOutput(build.root, build);
    expect(readdirSync(join(build.output, 'assets'))).toEqual([]);
    expect(files(join(build.output, 'worker'))).toContain('index.js');
  });

  // Creating a symbolic link needs a privilege on Windows.
  it.skipIf(process.platform === 'win32')('copies the files that links point to', () => {
    const build = createBuild();
    write(join(build.root, 'shared/logo.svg'), '<svg/>');
    symlinkSync(join(build.root, 'shared/logo.svg'), join(build.clientDir, 'logo.svg'));
    symlinkSync(join(build.root, 'shared'), join(build.clientDir, 'shared'));
    writeWorkerdOutput(build.root, build);

    for (const path of ['assets/logo.svg', 'assets/shared', 'assets/shared/logo.svg']) {
      expect(lstatSync(join(build.output, path)).isSymbolicLink(), path).toBe(false);
    }
    expect(readFileSync(join(build.output, 'assets/shared/logo.svg'), 'utf8')).toBe('<svg/>');
  });
});
