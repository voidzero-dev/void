import { EventEmitter } from 'node:events';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { ViteDevServer } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { pathExists } from '../../../../test/path-exists.ts';
import {
  findWorkerdBuildProblems,
  findWorkerdOutputDirectoryProblems,
  findWorkerdUnsupportedDevFields,
  findWorkerdUnsupportedFeatures,
  viteOutputDirectories,
  workerdDevWarningPlugin,
  workerdInferredFields,
  workerdServerEnvHint,
  writeWorkerdOutput,
} from '../../src/plugin-workerd-target.ts';
import type {
  WorkerdDevWorkerConfig,
  WorkerdTargetFacts,
} from '../../src/plugin-workerd-target.ts';
import { getHookHandler } from '../helpers/vite-hooks.ts';

/** The root of an app that does not exist: output directories are compared as they are written. */
const APP = join(tmpdir(), 'void-workerd-app-that-does-not-exist');

const supported: WorkerdTargetFacts = {
  root: APP,
  framework: undefined,
  keepsWorkerEntry: false,
  hasWorkerExports: false,
  output: undefined,
  usesDatabase: false,
  hasDatabaseDirectory: false,
  dialect: 'sqlite',
  authEnabled: false,
  usesEmail: false,
  hasInboundEmail: false,
  callsApps: false,
  acceptsAppCalls: false,
  serverEnvKeys: [],
  // Where a Void app is built unless its Vite config says otherwise.
  outputDirectories: [
    { environment: 'void_worker', directory: 'dist/ssr' },
    { environment: 'client', directory: 'dist/client' },
  ],
};

describe('findWorkerdUnsupportedFeatures', () => {
  it('accepts an app of API routes, pages, Durable Objects, KV and R2', () => {
    expect(findWorkerdUnsupportedFeatures(supported)).toEqual([]);
    expect(findWorkerdUnsupportedFeatures({ ...supported, output: 'server' })).toEqual([]);
  });

  it('accepts server env values, required or not', () => {
    expect(
      findWorkerdUnsupportedFeatures({
        ...supported,
        serverEnvKeys: ['API_TOKEN', 'LOG_LEVEL', 'apiUrl', '_PRIVATE', 'KEY_2'],
      }),
    ).toEqual([]);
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
      'calls to another app',
      { callsApps: true },
      `apps: calls between apps (apps) require target: "cloudflare". They are not available with target: 'workerd'.`,
    ],
    [
      'calls to another app and from one',
      { callsApps: true, acceptsAppCalls: true },
      `apps: calls between apps (apps and callers) require target: "cloudflare". They are not available with target: 'workerd'.`,
    ],
    [
      'server env values whose names differ only in case',
      { serverEnvKeys: ['API_KEY', 'LOG_LEVEL', 'Api_Key', 'api_key'] },
      `env: target: 'workerd' cannot tell the server values API_KEY, Api_Key, api_key apart. workerd reads each of them from the environment variable API_KEY.`,
    ],
    [
      'a server env value that no environment variable can name',
      { serverEnvKeys: ['API_TOKEN', 'api-key'] },
      `env: target: 'workerd' cannot pass the server value "api-key" to the app. workerd reads it from an environment variable, so its name can have only letters, digits and underscores.`,
    ],
    [
      'an output directory in which the build of the target would be written',
      { outputDirectories: [{ environment: 'void_worker', directory: '.void/workerd/worker' }] },
      `output: The output directory of the "void_worker" environment (".void/workerd/worker") overlaps the workerd build or its persistent data directory. Set another directory as build.outDir or environments.void_worker.build.outDir in the Vite config.`,
    ],
    [
      'a framework app',
      { framework: 'sveltekit' },
      `framework: framework adapter mode (sveltekit) requires target: "cloudflare". It is not available with target: 'workerd'.`,
    ],
    [
      "the app's own Worker entrypoint",
      { keepsWorkerEntry: true },
      `worker: a Worker entrypoint of your own (cloudflare.main) requires target: "cloudflare". It is not available with target: 'workerd'.`,
    ],
    [
      'named Worker exports',
      { hasWorkerExports: true },
      `worker: named Worker exports (worker.exports.ts) require target: "cloudflare". They are not available with target: 'workerd'.`,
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
      root: APP,
      framework: 'astro',
      keepsWorkerEntry: true,
      hasWorkerExports: true,
      output: 'static',
      usesDatabase: true,
      hasDatabaseDirectory: false,
      dialect: 'sqlite',
      authEnabled: true,
      usesEmail: true,
      hasInboundEmail: false,
      callsApps: false,
      acceptsAppCalls: true,
      serverEnvKeys: ['api.key', 'TOKEN', 'token'],
      outputDirectories: [
        { environment: 'void_worker', directory: '.void/workerd' },
        { environment: 'client', directory: 'dist/client' },
      ],
    });
    expect(problems.map((problem) => problem.slice(0, problem.indexOf(':')))).toEqual([
      'framework',
      'worker',
      'worker',
      'static',
      'db',
      'auth',
      'email',
      'apps',
      'env',
      'env',
      'output',
    ]);
    for (const problem of problems.slice(0, 8)) {
      expect(problem).toMatch(/not available with target: 'workerd'\.$/);
    }
    for (const problem of problems.slice(8, 10)) {
      expect(problem).toMatch(/^env: target: 'workerd' cannot /);
    }
  });
});

describe('findWorkerdOutputDirectoryProblems', () => {
  const directory = (path: string) => [{ environment: 'void_worker', directory: path }];

  it.each([
    'dist/ssr',
    'dist/client',
    'build',
    // Next to the build of the target, not in it.
    '.void/ssr',
    '.void/workerd-build',
    '.VOID/ssr',
    '../outside/dist',
  ])('accepts the output directory %j', (path) => {
    expect(findWorkerdOutputDirectoryProblems(APP, directory(path))).toEqual([]);
  });

  it.each([
    // The Cloudflare build empties its output directory: the data of the app would be gone.
    ['.void/workerd', '.void/workerd'],
    ['.void', '.void'],
    ['the app root', ''],
    ['a directory above the app root', '..'],
    // The target replaces these with a copy of the output: of itself, here.
    ['.void/workerd/worker', '.void/workerd/worker'],
    ['.void/workerd/assets', '.void/workerd/assets'],
    ['.void/workerd/.cloudflare', '.void/workerd/.cloudflare/state'],
    ['a directory of its own in .void/workerd', '.void/workerd/dist/ssr'],
    ['a path that is not normalized', 'dist/../.void/workerd/worker/'],
    // No path tells whether its volume takes names that differ only in case for one name.
    ['.void/workerd under a name in another case', '.void/WORKERD'],
    ['a directory below such a name', '.VOID/Workerd/.cloudflare'],
  ])('refuses %s as an output directory', (_title, path) => {
    const problems = findWorkerdOutputDirectoryProblems(APP, directory(path));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(
      `The output directory of the "void_worker" environment (${JSON.stringify(path === '' ? '.' : path)}) overlaps the workerd build or its persistent data directory.`,
    );
  });

  it('names each environment whose output directory it refuses, and the setting to change', () => {
    expect(
      findWorkerdOutputDirectoryProblems(APP, [
        { environment: 'void_worker', directory: 'dist/ssr' },
        { environment: 'client', directory: '.void/workerd/client' },
      ]),
    ).toEqual([
      `output: The output directory of the "client" environment (".void/workerd/client") overlaps the workerd build or its persistent data directory. Set another directory as build.outDir or environments.client.build.outDir in the Vite config.`,
    ]);
  });

  it('names the setting of a directory that build.outDir does not name', () => {
    expect(
      findWorkerdOutputDirectoryProblems(APP, [
        {
          environment: 'client',
          directory: '.void/workerd',
          setting: 'rolldownOptions.output.dir',
        },
      ]),
    ).toEqual([
      `output: The output directory of the "client" environment (".void/workerd") overlaps the workerd build or its persistent data directory. Set another directory as build.rolldownOptions.output.dir or environments.client.build.rolldownOptions.output.dir in the Vite config.`,
    ]);
  });

  // A path can name the directory of the output without looking like it. The directories are
  // then compared as the file system has them, which only a real one can tell.
  describe('in a file system', () => {
    const roots: Array<string> = [];
    afterEach(() =>
      Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))),
    );

    /** An app root, with the data of an app that ran before unless `ran` is false. */
    async function createApp(ran = true): Promise<string> {
      const root = await mkdtemp(join(tmpdir(), 'void-workerd-directories-'));
      roots.push(root);
      await mkdir(join(root, ran ? '.void/workerd/.cloudflare/state' : '.void'), {
        recursive: true,
      });
      await mkdir(join(root, 'dist'));
      return root;
    }

    /** Makes `link` a link to the directory `target`, both in the app at `root`. */
    async function linkTo(root: string, link: string, target: string): Promise<void> {
      await mkdir(join(root, target), { recursive: true });
      await mkdir(dirname(join(root, link)), { recursive: true });
      // A junction needs no privilege on Windows.
      await symlink(join(root, target), join(root, link), 'junction');
    }

    const refused = (path: string): Array<unknown> => [
      expect.stringContaining(
        `The output directory of the "void_worker" environment (${JSON.stringify(path)}) overlaps the workerd build or its persistent data directory.`,
      ),
    ];

    it('accepts the usual directories of an app, also below a root that is itself a link', async () => {
      // The temporary directory of macOS is a link (/var to /private/var).
      const root = await createApp();
      for (const path of ['dist/ssr', 'dist/client', '.void/ssr', 'missing/deeper/dist']) {
        expect(findWorkerdOutputDirectoryProblems(root, directory(path)), path).toEqual([]);
      }
    });

    // Creating a symbolic link needs a privilege on Windows.
    describe.skipIf(process.platform === 'win32')('with links', () => {
      it.each(['.cloudflare', '.wrangler'])(
        'refuses a directory that a link leads into the output, with data in %s',
        async (data) => {
          const root = await createApp();
          await mkdir(join(root, '.void/workerd', data), { recursive: true });
          await symlink(join(root, '.void'), join(root, 'state'));
          await symlink(join(root, '.void/workerd'), join(root, 'served'));
          await symlink(join(root, '.void/workerd', data), join(root, 'data'));
          for (const path of [
            'state/workerd',
            'state/workerd/worker',
            'served',
            'served/assets',
            // The data of the app, which a build would empty.
            `served/${data}`,
            'data',
          ]) {
            expect(findWorkerdOutputDirectoryProblems(root, directory(path)), path).toEqual(
              refused(path),
            );
          }
          // A link to another directory of the app leads nowhere near the output.
          await symlink(join(root, 'dist'), join(root, 'out'));
          expect(findWorkerdOutputDirectoryProblems(root, directory('out/ssr'))).toEqual([]);
          expect(findWorkerdOutputDirectoryProblems(root, directory('state/ssr'))).toEqual([]);
        },
      );

      it('refuses such a directory before the first build, when only .void/ exists', async () => {
        const root = await createApp(false);
        await symlink(join(root, '.void'), join(root, 'state'));
        expect(findWorkerdOutputDirectoryProblems(root, directory('state/workerd'))).toEqual(
          refused('state/workerd'),
        );
      });

      it('refuses the directory that the output is a link to, and one that holds the link', async () => {
        const root = await createApp(false);
        await mkdir(join(root, 'volume/app/.cloudflare'), { recursive: true });
        await symlink(join(root, 'volume/app'), join(root, '.void/workerd'));
        for (const path of ['volume/app', 'volume/app/worker', 'volume', '.void']) {
          expect(findWorkerdOutputDirectoryProblems(root, directory(path)), path).toEqual(
            refused(path),
          );
        }
        expect(findWorkerdOutputDirectoryProblems(root, directory('volume/other'))).toEqual([]);
      });
    });

    // workerd keeps the data of the app next to `worker/` and `assets/`. Any part of it can be on
    // another volume through a link.
    describe.each([
      ['all data', '.cloudflare'],
      ['the data of an earlier workerd', '.wrangler/state/workerd'],
      // The command that workerd prints to move that data moves the link itself.
      ['the data that was moved from there', '.cloudflare/state/workerd/v1'],
      ['the data of one Durable Object class', '.cloudflare/state/workerd/v1/app-Counter'],
      ['the files of R2', '.cloudflare/state/workerd/v1/r2/blobs'],
      ['the data of a workerd that keeps it elsewhere', '.state/v2'],
    ])('with %s through a link at %s', (_title, link) => {
      it('refuses the volume, a directory that holds it and one in it', async () => {
        const root = await createApp(false);
        await linkTo(root, `.void/workerd/${link}`, 'volumes/app');
        for (const path of ['volumes/app', 'volumes', 'volumes/app/dist']) {
          expect(findWorkerdOutputDirectoryProblems(root, directory(path)), path).toEqual([
            `output: The output directory of the "void_worker" environment ("${path}") overlaps .void/workerd/${link}, where workerd keeps data of the app. Set another directory as build.outDir or environments.void_worker.build.outDir in the Vite config.`,
          ]);
        }
        for (const path of ['dist', 'volumes/other']) {
          expect(findWorkerdOutputDirectoryProblems(root, directory(path)), path).toEqual([]);
        }
      });

      it.each(['.void/workerd/worker', '.void/workerd/assets', '.cloudflare/output'])(
        'refuses a volume in %s, which every build replaces',
        async (replaced) => {
          const root = await createApp(false);
          await linkTo(root, `.void/workerd/${link}`, `${replaced}/volume`);
          expect(findWorkerdOutputDirectoryProblems(root, directory('dist'))).toEqual([
            `output: .void/workerd/${link} overlaps ${replaced}, which every build replaces. Keep the data of the app in a separate directory.`,
          ]);
        },
      );
    });

    it('follows a link in the volume that another link leads to', async () => {
      const root = await createApp(false);
      await linkTo(root, '.void/workerd/.cloudflare', 'volumes/app');
      await linkTo(root, '.void/workerd/.cloudflare/state/workerd/v1/r2', 'volumes/files');
      expect(findWorkerdOutputDirectoryProblems(root, directory('volumes/files'))).toEqual([
        expect.stringContaining('overlaps .void/workerd/.cloudflare/state/workerd/v1/r2, where'),
      ]);
      expect(findWorkerdOutputDirectoryProblems(root, directory('volumes/other'))).toEqual([]);
    });

    it('accepts links that lead back to the data, and one that leads nowhere', async () => {
      const root = await createApp();
      await linkTo(root, '.void/workerd/.cloudflare/state/again', '.void/workerd/.cloudflare');
      await linkTo(root, '.void/workerd/.cloudflare/state/gone', 'volumes/gone');
      await rm(join(root, 'volumes'), { recursive: true });
      expect(findWorkerdOutputDirectoryProblems(root, directory('dist'))).toEqual([]);
    });

    it.each(['worker', 'assets', 'wrangler.json'])(
      'accepts a link at %s, which a build replaces',
      async (replaced) => {
        const root = await createApp();
        await linkTo(root, `.void/workerd/${replaced}`, 'dist/client');
        expect(findWorkerdOutputDirectoryProblems(root, directory('dist/client'))).toEqual([]);
      },
    );

    it('refuses an output of the target in the output of Cloudflare', async () => {
      const root = await createApp(false);
      await mkdir(join(root, '.cloudflare/output/app'), { recursive: true });
      await symlink(join(root, '.cloudflare/output/app'), join(root, '.void/workerd'), 'junction');
      expect(findWorkerdOutputDirectoryProblems(root, directory('dist'))).toEqual([
        'output: .void/workerd overlaps .cloudflare/output, which every build replaces. Keep the data of the app in a separate directory.',
      ]);
    });

    // The data is in `volumes/app`, where no build removes it. An app that reaches it through a link
    // that a build removes does not start any more.
    describe.each([
      ['a link that leads to another link', 'volumes/app', ''],
      ['a link through a directory that is a link', 'volumes', '/app'],
    ])('with data behind %s', (_title, target, rest) => {
      const link = '.void/workerd/.cloudflare/state/one';

      it.each([
        ['dist/client', `overlaps ${link}, where workerd keeps data of the app.`],
        ...['.void/workerd/worker', '.void/workerd/assets', '.cloudflare/output'].map((path) => [
          path,
          `${link} overlaps ${path}, which every build replaces.`,
        ]),
      ])('refuses the second one in %s, which a build empties', async (path, message) => {
        const root = await createApp();
        await linkTo(root, `${path}/next`, target);
        await linkTo(root, link, `${path}/next${rest}`);
        expect(findWorkerdOutputDirectoryProblems(root, directory('dist/client'))).toEqual([
          expect.stringContaining(message),
        ]);
      });

      it('accepts the second one in a directory that no build empties', async () => {
        const root = await createApp();
        await linkTo(root, 'dist/next', target);
        await linkTo(root, link, `dist/next${rest}`);
        expect(findWorkerdOutputDirectoryProblems(root, directory('dist/client'))).toEqual([]);
      });
    });

    it('refuses an output directory with a link on the way to a volume that is not mounted', async () => {
      const root = await createApp();
      await linkTo(root, 'dist/client/next', 'volumes/app');
      await linkTo(root, '.void/workerd/.cloudflare/state/one', 'dist/client/next');
      await rm(join(root, 'volumes'), { recursive: true });
      expect(findWorkerdOutputDirectoryProblems(root, directory('dist/client'))).toHaveLength(1);
      expect(findWorkerdOutputDirectoryProblems(root, directory('dist/ssr'))).toEqual([]);
    });

    it('refuses an output directory with a link on the way to .void', async () => {
      const root = await createApp(false);
      await rm(join(root, '.void'), { recursive: true });
      await linkTo(root, 'dist/client/void', 'elsewhere');
      await linkTo(root, '.void', 'dist/client/void');
      expect(findWorkerdOutputDirectoryProblems(root, directory('dist/client'))).toEqual(
        refused('dist/client'),
      );
      expect(findWorkerdOutputDirectoryProblems(root, directory('dist/ssr'))).toEqual([]);
    });

    // A volume can take the two forms of a letter with an accent for one name, as macOS does.
    it('refuses the volume under a name in the other Unicode form', async () => {
      const root = await createApp();
      await linkTo(root, '.void/workerd/.cloudflare/state/one', 'volumes/caf\u00e9');
      expect(findWorkerdOutputDirectoryProblems(root, directory('volumes/cafe\u0301'))).toEqual([
        expect.stringContaining('overlaps .void/workerd/.cloudflare/state/one, where'),
      ]);
    });

    // Windows makes a relative link only with a privilege, and takes `..` out of a path as text.
    describe.skipIf(process.platform === 'win32')('with a relative link', () => {
      /** An app with `target`, a path from its root, as the text of a link among the data. */
      async function createLinkedApp(target: string): Promise<string> {
        const root = await createApp();
        await mkdir(join(root, 'volumes/app'), { recursive: true });
        await symlink(`../../../../${target}`, join(root, '.void/workerd/.cloudflare/state/one'));
        return root;
      }

      it('refuses the volume', async () => {
        const root = await createLinkedApp('volumes/app');
        expect(findWorkerdOutputDirectoryProblems(root, directory('volumes'))).toHaveLength(1);
        expect(findWorkerdOutputDirectoryProblems(root, directory('dist/client'))).toEqual([]);
      });

      it('refuses a directory that the link passes on the way to the volume', async () => {
        const root = await createLinkedApp('dist/client/sub/../../../volumes/app');
        await mkdir(join(root, 'dist/client/sub'), { recursive: true });
        expect(findWorkerdOutputDirectoryProblems(root, directory('dist/client'))).toHaveLength(1);
        expect(findWorkerdOutputDirectoryProblems(root, directory('dist/ssr'))).toEqual([]);
      });

      it('takes .. after a link from where that link leads', async () => {
        const root = await createLinkedApp('other/../app');
        await linkTo(root, 'other', 'volumes/other');
        expect(findWorkerdOutputDirectoryProblems(root, directory('volumes/app'))).toHaveLength(1);
        expect(findWorkerdOutputDirectoryProblems(root, directory('app'))).toEqual([]);
      });

      // The file system does not get to the second name: the first one is no directory.
      it.each(['missing', 'file'])('accepts a link to %s/.. and back to itself', async (name) => {
        const root = await createLinkedApp(`${name}/../.void/workerd/.cloudflare/state/one`);
        await writeFile(join(root, 'file'), '');
        expect(findWorkerdOutputDirectoryProblems(root, directory('dist'))).toEqual([]);
      });

      it('refuses the build while a link leads back to itself', async () => {
        const root = await createLinkedApp('.void/workerd/.cloudflare/state/one');
        expect(findWorkerdOutputDirectoryProblems(root, directory('dist'))).toEqual([
          expect.stringMatching(/^output: Cannot tell .*: ELOOP: .*\/state\/one'\./),
        ]);
      });
    });

    // workerd uses a directory that it cannot list: it knows the names in it. Root lists them all.
    describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'with a directory that the build cannot list',
      () => {
        it.each([
          ['the output', '.void/workerd', 0o311, "scandir '.*/.void/workerd'"],
          ['a part of the data', '.void/workerd/.cloudflare', 0o311, "scandir '.*/.cloudflare'"],
          ['a linked volume', 'volumes/app', 0o311, "scandir '.*/volumes/app'"],
          // The error names the link that leads through the directory.
          ['the way to a volume', 'volumes', 0o600, "stat '.*/.cloudflare/state/one'"],
        ])('refuses the build until it can read %s', async (_title, path, mode, failure) => {
          const root = await createApp();
          await linkTo(root, '.void/workerd/.cloudflare/state/one', 'volumes/app');
          await chmod(join(root, path), mode);
          let problems: Array<string>;
          try {
            problems = findWorkerdOutputDirectoryProblems(root, directory('dist'));
          } finally {
            await chmod(join(root, path), 0o755);
          }
          expect(problems).toEqual([
            expect.stringMatching(
              new RegExp(
                `^output: Cannot tell whether the build would remove data of the app in .void/workerd: EACCES: permission denied, ${failure}. Make this path readable for the user who builds\\. If it is not part of the data, keep the data in a directory of its own\\.$`,
              ),
            ),
          ]);
          // As the message says.
          expect(findWorkerdOutputDirectoryProblems(root, directory('dist'))).toEqual([]);
        });
      },
    );

    // Creating a link to a file needs a privilege on Windows.
    it.skipIf(process.platform === 'win32')('refuses the directory of a linked file', async () => {
      const root = await createApp();
      await mkdir(join(root, 'volumes'));
      await writeFile(join(root, 'volumes/one.sqlite'), 'stored data');
      await symlink(
        join(root, 'volumes/one.sqlite'),
        join(root, '.void/workerd/.cloudflare/state/one.sqlite'),
      );
      expect(findWorkerdOutputDirectoryProblems(root, directory('volumes'))).toEqual([
        expect.stringContaining('overlaps .void/workerd/.cloudflare/state/one.sqlite, where'),
      ]);
    });

    // The default volumes of macOS and Windows take names that differ in case for one name, and
    // so does a directory of a macOS host that is mounted in a Linux container. No path tells,
    // so such a name counts as the name of the output on every volume, also where it is another
    // directory.
    it.each([
      ['an app that ran before', true],
      ['an app before its first build', false],
    ])('refuses the output under a name in another case, for %s', async (_title, ran) => {
      const root = await createApp(ran);
      for (const path of [
        '.void/WORKERD',
        '.VOID/workerd/worker',
        '.Void/Workerd/Assets/x',
        // The data of the app, which a build would empty where the volume ignores case.
        '.void/WORKERD/.cloudflare',
      ]) {
        expect(findWorkerdOutputDirectoryProblems(root, directory(path)), path).toEqual(
          refused(path),
        );
      }
      expect(findWorkerdOutputDirectoryProblems(root, directory('.VOID/ssr'))).toEqual([]);
    });
  });
});

describe('viteOutputDirectories', () => {
  /**
   * Vite's resolved config of an app at `root`, with the output options of each environment. The
   * `build.outDir` of an environment is the directory that the Cloudflare plugin sets.
   */
  function resolved(outputs: Record<string, unknown>, root = APP) {
    return {
      root,
      environments: Object.fromEntries(
        Object.entries(outputs).map(([name, output]) => [
          name,
          { build: { outDir: `.cloudflare/output/${name}`, rolldownOptions: { output } } },
        ]),
      ),
    } as unknown as Parameters<typeof viteOutputDirectories>[1];
  }

  it('names build.outDir for an environment whose outputs name no directory', () => {
    const config = resolved({
      client: undefined,
      void_worker: { entryFileNames: '[name].js' },
      ssr: [{ format: 'es' }, { format: 'cjs' }],
    });
    expect(viteOutputDirectories(APP, config, ['client', 'void_worker', 'ssr'])).toEqual([
      { environment: 'client', directory: '.cloudflare/output/client' },
      { environment: 'void_worker', directory: '.cloudflare/output/void_worker' },
      { environment: 'ssr', directory: '.cloudflare/output/ssr' },
    ]);
  });

  it('names the dir of each output of an environment, relative to the app root', () => {
    const config = resolved({
      client: { dir: '.void/workerd' },
      void_worker: [
        { dir: 'out/a' },
        { format: 'cjs' },
        { dir: `${APP}/out/b/` },
        { dir: 'out/a' },
        { dir: '../outside' },
      ],
    });
    expect(viteOutputDirectories(APP, config, ['void_worker', 'client'])).toEqual([
      // Vite writes the output without a `dir` to `build.outDir`.
      { environment: 'void_worker', directory: '.cloudflare/output/void_worker' },
      { environment: 'void_worker', directory: 'out/a', setting: 'rolldownOptions.output.dir' },
      { environment: 'void_worker', directory: 'out/b', setting: 'rolldownOptions.output.dir' },
      {
        environment: 'void_worker',
        directory: '../outside',
        setting: 'rolldownOptions.output.dir',
      },
      // Every output of `client` has a `dir`, so nothing is written to its `build.outDir`.
      { environment: 'client', directory: '.void/workerd', setting: 'rolldownOptions.output.dir' },
    ]);
  });

  it('reads only the environments that are asked for, each once', () => {
    const config = resolved({ client: { dir: 'out/client' }, ssr: { dir: '.void/workerd' } });
    // The Cloudflare build of a Void app does not build the `ssr` environment.
    expect(viteOutputDirectories(APP, config, ['client', 'client', 'missing'])).toEqual([
      { environment: 'client', directory: 'out/client', setting: 'rolldownOptions.output.dir' },
    ]);
  });

  it('resolves a directory from the root of the Vite config, as Vite does', () => {
    const config = resolved({ client: [{ dir: '../.void/workerd' }, {}] }, `${APP}/web`);
    expect(viteOutputDirectories(APP, config, ['client'])).toEqual([
      { environment: 'client', directory: 'web/.cloudflare/output/client' },
      { environment: 'client', directory: '.void/workerd', setting: 'rolldownOptions.output.dir' },
    ]);
  });
});

/**
 * The Worker config of `vp dev` for playground/workerd-app. Unlike the build's, `main` is the
 * absolute path of the generated entry, `vars` holds the `.env` values and dev-only `__VOID_*`
 * values, asset routing lets Vite's own URLs through, and there is no `name` or `no_bundle`.
 */
const devConfig = {
  durable_objects: { bindings: [{ name: 'COUNTER', class_name: 'CounterDurableObject' }] },
  migrations: [{ tag: 'void-durable-counter-v1', new_sqlite_classes: ['CounterDurableObject'] }],
  compatibility_date: '2026-03-24',
  compatibility_flags: ['nodejs_als'],
  vars: { GREETING: 'from .env', __VOID_EMAIL_FROM: 'Acme <noreply@example.com>' },
  main: '/home/me/app/.void/entry.ts',
  assets: {
    binding: 'ASSETS',
    not_found_handling: 'none',
    run_worker_first: ['!/@vite/*', '!/@id/*', '!/@fs/*', '!/node_modules/*', '/**'],
  },
  kv_namespaces: [{ binding: 'KV', id: 'local' }],
  r2_buckets: [{ binding: 'STORAGE', bucket_name: 'default' }],
};

/**
 * The dev server's view of an app whose own Cloudflare config sets the fields `declared`, to
 * the values that `config` has for them, and to whose build Void adds the fields `inferred`.
 */
function dev(
  config: Record<string, unknown>,
  { declared = [], inferred = [] }: { declared?: Array<string>; inferred?: Array<string> } = {},
): WorkerdDevWorkerConfig {
  return {
    config,
    declared: Object.fromEntries(declared.map((field) => [field, config[field]])),
    inferred: new Set(inferred),
  };
}

describe('workerdInferredFields', () => {
  it('names the field that Void adds for each feature of the files of an app', () => {
    expect([...workerdInferredFields({})]).toEqual([]);
    expect([...workerdInferredFields({ needsAI: false, needsBrowser: false })]).toEqual([]);
    expect([...workerdInferredFields({ needsAI: true })]).toEqual(['ai']);
    expect([...workerdInferredFields({ needsBrowser: true })]).toEqual(['browser']);
    expect([...workerdInferredFields({ needsSandbox: true })]).toEqual(['containers']);
    expect([
      ...workerdInferredFields({ needsAI: true, needsBrowser: true, needsSandbox: true }),
    ]).toEqual(['ai', 'browser', 'containers']);
  });
});

describe('findWorkerdUnsupportedDevFields', () => {
  it('finds nothing in the dev config of a supported app', () => {
    expect(findWorkerdUnsupportedDevFields(dev(devConfig))).toEqual([]);
  });

  it('ignores what a build replaces: Wrangler environments and module rules', () => {
    const config = {
      ...devConfig,
      env: { staging: { vars: { STAGE: 'staging' } } },
      rules: [{ type: 'Text', globs: ['**/*.md'] }],
    };
    expect(findWorkerdUnsupportedDevFields(dev(config, { declared: ['env', 'rules'] }))).toEqual(
      [],
    );
  });

  it('does not look into the values of the fields a build writes', () => {
    const config = {
      ...devConfig,
      kv_namespaces: [{ binding: 'KV', id: 'remote-id', remote: true }],
      r2_buckets: [{ binding: 'STORAGE', bucket_name: 'files', remote: true }],
    };
    expect(
      findWorkerdUnsupportedDevFields(dev(config, { declared: ['kv_namespaces', 'r2_buckets'] })),
    ).toEqual([]);
  });

  it('finds nothing in the dev config of an app with a cron job, a queue and a Workflow', () => {
    const config = {
      ...devConfig,
      triggers: { crons: ['* * * * *'] },
      queues: {
        producers: [{ queue: 'jobs', binding: 'QUEUE_JOBS' }],
        consumers: [{ queue: 'jobs', max_batch_timeout: 1 }],
      },
      // In dev as in a build, the name starts with the name of the package.
      workflows: [{ name: 'my-app_greet', binding: 'WORKFLOW_GREET', class_name: 'GreetWorkflow' }],
    };
    expect(findWorkerdUnsupportedDevFields(dev(config))).toEqual([]);
    expect(
      findWorkerdUnsupportedDevFields(
        dev(config, { declared: ['triggers', 'queues', 'workflows'] }),
      ),
    ).toEqual([]);
  });

  it('reports the keys of a queue and of a Workflow that workerd does not read', () => {
    const config = {
      ...devConfig,
      queues: { consumers: [{ queue: 'jobs', visibility_timeout_ms: 1000 }] },
      workflows: [{ name: 'flow', binding: 'FLOW', class_name: 'Flow', schedules: ['0 * * * *'] }],
    };
    expect(findWorkerdUnsupportedDevFields(dev(config))).toEqual([
      'queues.consumers.visibility_timeout_ms',
      'workflows.schedules',
    ]);
  });

  it.each<[string, unknown]>([
    ['limits', { cpu_ms: 50 }],
    ['send_email', [{ name: 'MAILER' }]],
    ['version_metadata', { binding: 'VERSION' }],
  ])('reports %s, which the build refuses', (field, value) => {
    expect(findWorkerdUnsupportedDevFields(dev({ ...devConfig, [field]: value }))).toEqual([field]);
  });

  // Void adds these for a feature that the files of the app use. The dev server reads the files
  // of the dev environment and a build those of production (`.dev.ts`, `.prod.ts`).
  describe.each<[string, unknown]>([
    ['ai', { binding: 'AI', remote: true }],
    ['browser', { binding: 'BROWSER' }],
    ['containers', [{ class_name: 'SandboxV1' }]],
  ])('%s, which Void adds for a feature of the files of an app', (field, value) => {
    const withField = { ...devConfig, [field]: value };

    it('is reported when the files of a build use the feature', () => {
      expect(findWorkerdUnsupportedDevFields(dev(withField, { inferred: [field] }))).toEqual([
        field,
      ]);
    });

    it('is reported when only the files of a build use the feature', () => {
      expect(findWorkerdUnsupportedDevFields(dev(devConfig, { inferred: [field] }))).toEqual([
        field,
      ]);
    });

    it('is not reported when only the files of the dev server use the feature', () => {
      expect(findWorkerdUnsupportedDevFields(dev(withField))).toEqual([]);
    });

    it('is reported when the config of the app sets it, whatever the files use', () => {
      expect(findWorkerdUnsupportedDevFields(dev(withField, { declared: [field] }))).toEqual([
        field,
      ]);
    });
  });

  it('reports the assets keys that workerd does not read', () => {
    const config = { ...devConfig, assets: { ...devConfig.assets, jurisdiction: 'eu' } };
    expect(findWorkerdUnsupportedDevFields(dev(config))).toEqual(['assets.jurisdiction']);
  });

  it('counts Workers AI, which only a build binds when Void reaches it in dev', () => {
    expect(findWorkerdUnsupportedDevFields(dev(devConfig, { inferred: ['ai'] }))).toEqual(['ai']);
    const bound = { ...devConfig, ai: { binding: 'AI', remote: true } };
    expect(findWorkerdUnsupportedDevFields(dev(bound, { inferred: ['ai'] }))).toEqual(['ai']);
  });

  it('reports d1_databases only when the app declares it, since Void adds it for a feature named apart', () => {
    const config = {
      ...devConfig,
      d1_databases: [{ binding: 'DB', database_name: 'default', database_id: 'local' }],
    };
    expect(findWorkerdUnsupportedDevFields(dev(config))).toEqual([]);
    expect(findWorkerdUnsupportedDevFields(dev(config, { declared: ['d1_databases'] }))).toEqual([
      'd1_databases',
    ]);
  });

  it('reports a field of the app that only the dev server takes out of its config', () => {
    // While its files use void/email, the dev server removes a send binding list that has
    // only the binding that Void reserves. A build keeps every field of the app's own config.
    const sendEmail = [{ name: 'SEND_EMAIL' }];
    expect(
      findWorkerdUnsupportedDevFields({
        config: devConfig,
        declared: { send_email: sendEmail },
        inferred: new Set(),
      }),
    ).toEqual(['send_email']);
    // Named once when the dev server keeps it.
    expect(
      findWorkerdUnsupportedDevFields(
        dev({ ...devConfig, send_email: sendEmail }, { declared: ['send_email'] }),
      ),
    ).toEqual(['send_email']);
  });

  it('leaves out what a build drops, also when the app sets it', () => {
    const config = { ...devConfig, env: { staging: {} }, rules: [{ type: 'Text', globs: ['*'] }] };
    expect(
      findWorkerdUnsupportedDevFields({
        config: devConfig,
        declared: { env: config.env, rules: config.rules },
        inferred: new Set(),
      }),
    ).toEqual([]);
  });

  it('accepts the secrets that a Worker requires, which a build passes through workerd', () => {
    const config = { ...devConfig, secrets: { required: ['API_TOKEN'] } };
    expect(findWorkerdUnsupportedDevFields(dev(config))).toEqual([]);
    expect(findWorkerdUnsupportedDevFields(dev(config, { declared: ['secrets'] }))).toEqual([]);
  });

  it('reports a Secrets Store binding that the app declares', () => {
    const config = {
      ...devConfig,
      secrets_store_secrets: [{ binding: 'KEY', store_id: 'store', secret_name: 'key' }],
    };
    expect(
      findWorkerdUnsupportedDevFields(dev(config, { declared: ['secrets_store_secrets'] })),
    ).toEqual(['secrets_store_secrets']);
  });
});

describe('findWorkerdBuildProblems', () => {
  const browser = { ...devConfig, browser: { binding: 'BROWSER' } };

  it('names the features, then the Worker config fields, as the build does', () => {
    expect(
      findWorkerdBuildProblems(
        { ...supported, usesDatabase: true, hasDatabaseDirectory: true },
        dev({ ...browser, limits: { cpu_ms: 50 } }, { inferred: ['browser'] }),
      ),
    ).toEqual([
      `db: void/db and db/ require target: "cloudflare". They are not available with target: 'workerd'.`,
      `workerd: the Worker config fields "browser", "limits" require target: "cloudflare". They are not available with target: 'workerd'.`,
    ]);
  });

  it('names the bindings that share data, which the build refuses', () => {
    const problems = findWorkerdBuildProblems(
      supported,
      dev(
        {
          ...devConfig,
          kv_namespaces: [
            { binding: 'KV', id: 'shared' },
            { binding: 'CACHE', id: 'shared' },
          ],
        },
        { declared: ['kv_namespaces'] },
      ),
    );
    expect(problems.map((problem) => problem.slice(0, problem.indexOf('.')))).toEqual([
      `kv: target: 'workerd' cannot give the bindings "KV" and "CACHE" the one KV namespace that they share ("shared")`,
    ]);
  });

  it('names an output directory that the build refuses', () => {
    const problems = findWorkerdBuildProblems(
      {
        ...supported,
        outputDirectories: [{ environment: 'void_worker', directory: '.void/workerd' }],
      },
      dev(devConfig),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain('the "void_worker" environment (".void/workerd") overlaps');
  });

  it('names a server env value that workerd cannot read, which the dev server still serves', () => {
    expect(
      findWorkerdBuildProblems(
        { ...supported, serverEnvKeys: ['TOKEN', 'token'] },
        dev({ ...devConfig, secrets: { required: ['TOKEN', 'token'] } }),
      ),
    ).toEqual([
      `env: target: 'workerd' cannot tell the server values TOKEN, token apart. workerd reads each of them from the environment variable TOKEN.`,
    ]);
  });

  it('names compatibility settings with which the app could not read its server env values', () => {
    // The dev server runs with them, since it passes the values themselves.
    const helpers = dev({
      ...devConfig,
      compatibility_flags: ['nodejs_als', 'fetcher_has_get_put_delete'],
    });
    const problems = findWorkerdBuildProblems(
      { ...supported, serverEnvKeys: ['API_TOKEN'] },
      helpers,
    );
    expect(problems.map((problem) => problem.slice(0, problem.indexOf('.')))).toEqual([
      `env: target: 'workerd' cannot pass server values to the app with the compatibility flag "fetcher_has_get_put_delete"`,
    ]);
    // An app without server env values has no binding to read.
    expect(findWorkerdBuildProblems(supported, helpers)).toEqual([]);
  });

  it('names the features alone without a Worker config', () => {
    expect(findWorkerdBuildProblems({ ...supported, framework: 'tanstack-start' })).toEqual(
      findWorkerdUnsupportedFeatures({ ...supported, framework: 'tanstack-start' }),
    );
    expect(findWorkerdBuildProblems(supported)).toEqual([]);
    expect(findWorkerdBuildProblems(supported, dev(devConfig))).toEqual([]);
  });
});

describe('workerdDevWarningPlugin', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Starts the plugin on a stand-in dev server and returns what it printed once ready. */
  function warnings(problems: Array<string>, plugins: Array<{ name: string }> = []): Array<string> {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const httpServer = new EventEmitter();
    const server = { config: { plugins }, httpServer } as unknown as ViteDevServer;
    const plugin = workerdDevWarningPlugin(() => problems);
    expect(plugin.apply).toBe('serve');
    const configureServer = getHookHandler(plugin.configureServer);
    void configureServer.call({} as ThisParameterType<typeof configureServer>, server);
    expect(log).not.toHaveBeenCalled();
    httpServer.emit('listening');
    vi.runAllTimers();
    return log.mock.calls.map((args) => stripVTControlCharacters(args.join(' ')));
  }

  it('warns once the server is ready that the build will fail, with each reason', () => {
    const printed = warnings(['db: first reason.', 'workerd: second reason.']);
    expect(printed).toHaveLength(1);
    expect(printed[0]).toMatch(
      /\[void\] A build for target: 'workerd' will fail:\n {2}• db: first reason\.\n {2}• workerd: second reason\.$/,
    );
  });

  it('stays quiet for an app that the build accepts', () => {
    expect(warnings([])).toEqual([]);
  });

  it("stays quiet in Vitest's server", () => {
    expect(warnings(['db: a reason.'], [{ name: 'vitest' }])).toEqual([]);
  });
});

describe('writeWorkerdOutput', () => {
  const roots: Array<string> = [];
  afterEach(() =>
    Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))),
  );

  const builtConfig = {
    name: 'app',
    main: 'index.js',
    compatibility_date: '2026-03-24',
    no_bundle: true,
    rules: [{ type: 'ESModule', globs: ['**/*.js', '**/*.mjs'] }],
    assets: { binding: 'ASSETS', directory: '../client' },
  };

  async function write(path: string, content: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }

  /** An app root with a finished build in `dist/`. */
  async function createBuild(config: Record<string, unknown> = builtConfig) {
    const root = await mkdtemp(join(tmpdir(), 'void-workerd-output-'));
    roots.push(root);
    const workerDir = join(root, 'dist/ssr');
    const clientDir = join(root, 'dist/client');
    await write(join(workerDir, 'wrangler.json'), JSON.stringify(config));
    await write(join(workerDir, 'index.js'), 'export default {};');
    await write(join(workerDir, 'index.js.map'), '{}');
    await write(join(workerDir, 'assets/chunk-abc.js'), 'export const chunk = 1;');
    await write(join(workerDir, '.vite/manifest.json'), '{}');
    await write(join(clientDir, '_headers'), '/assets/*\n  Cache-Control: public\n');
    await write(join(clientDir, 'hello.txt'), 'hello');
    await write(join(clientDir, '.vite/manifest.json'), '{"client":true}');
    await write(join(clientDir, 'assets/pages-client-abc.js'), 'console.log(1);');
    return { root, workerDir, clientDir, output: join(root, '.void/workerd') };
  }

  /** Every file below `dir`, as sorted paths relative to it. */
  async function files(dir: string): Promise<Array<string>> {
    return (await readdir(dir, { recursive: true, withFileTypes: true }))
      .filter((entry) => !entry.isDirectory())
      .map((entry) =>
        join(entry.parentPath, entry.name)
          .slice(dir.length + 1)
          .replaceAll('\\', '/'),
      )
      .sort();
  }

  it('writes the config, the Worker modules and the assets as separate entries', async () => {
    const build = await createBuild();
    writeWorkerdOutput(build.root, build);

    expect((await readdir(build.output)).sort()).toEqual(['assets', 'worker', 'wrangler.json']);
    expect(JSON.parse(await readFile(join(build.output, 'wrangler.json'), 'utf8'))).toEqual({
      name: 'app',
      main: 'worker/index.js',
      compatibility_date: '2026-03-24',
      no_bundle: true,
      assets: { binding: 'ASSETS', directory: 'assets' },
    });
    // The build's own config, Vite's manifest and the source map are not Worker modules.
    expect(await files(join(build.output, 'worker'))).toEqual(['assets/chunk-abc.js', 'index.js']);
    // The client build is copied with the generated `_headers`.
    expect(await files(join(build.output, 'assets'))).toEqual([
      '.vite/manifest.json',
      '_headers',
      'assets/pages-client-abc.js',
      'hello.txt',
    ]);
    expect(await readFile(join(build.output, 'assets/hello.txt'), 'utf8')).toBe('hello');
  });

  it('leaves out of the assets what no deploy publishes, at any depth', async () => {
    const build = await createBuild();
    // Vite copies `public/` to the client build, with the files whose names start with a dot.
    const secrets = [
      '.env',
      '.env.production',
      '.envrc',
      '.dev.vars',
      '.dev.vars.staging',
      '.npmrc',
      '.yarnrc.yml',
      '.git/config',
      'docs/.git/HEAD',
      'docs/.env.local',
    ];
    await Promise.all(secrets.map((path) => write(join(build.clientDir, path), 'private')));
    // Other such files are assets like any other.
    await write(join(build.clientDir, '.well-known/security.txt'), 'Contact: a@example.com');
    await write(join(build.clientDir, 'docs/env.txt'), 'public');
    writeWorkerdOutput(build.root, build);

    expect(await files(join(build.output, 'assets'))).toEqual([
      '.vite/manifest.json',
      '.well-known/security.txt',
      '_headers',
      'assets/pages-client-abc.js',
      'docs/env.txt',
      'hello.txt',
    ]);
    // They stay in the build that this reads, where a deployment to Cloudflare skips them.
    expect(await files(build.clientDir)).toEqual(expect.arrayContaining(secrets));
  });

  it('leaves the source maps of the Worker in the build, and copies those of the client build', async () => {
    const build = await createBuild();
    await write(join(build.workerDir, 'assets/chunk-abc.js.map'), '{}');
    await write(join(build.clientDir, 'assets/pages-client-abc.js.map'), '{}');
    writeWorkerdOutput(build.root, build);

    // workerd reads no source map, and each can hold the source of the app.
    expect(await files(join(build.output, 'worker'))).toEqual(['assets/chunk-abc.js', 'index.js']);
    expect(await files(build.workerDir)).toEqual(
      expect.arrayContaining(['assets/chunk-abc.js.map', 'index.js.map']),
    );
    // A client build has source maps only when the app asks for them, to serve them.
    expect(await files(join(build.output, 'assets'))).toContain('assets/pages-client-abc.js.map');
  });

  it('binds the server env values that the Worker entry loads, the required ones first', async () => {
    const build = await createBuild({ ...builtConfig, secrets: { required: ['API_TOKEN'] } });
    const values = writeWorkerdOutput(build.root, build, ['LOG_LEVEL', 'API_TOKEN', 'REGION']);

    expect(values).toEqual([
      { key: 'API_TOKEN', required: true },
      { key: 'LOG_LEVEL', required: false },
      { key: 'REGION', required: false },
    ]);
    const written = JSON.parse(await readFile(join(build.output, 'wrangler.json'), 'utf8'));
    expect(written.secrets).toBeUndefined();
    expect(written.secrets_store_secrets).toEqual([
      { binding: 'API_TOKEN', store_id: 'local', secret_name: 'API_TOKEN' },
      { binding: 'LOG_LEVEL', store_id: 'local', secret_name: 'LOG_LEVEL' },
      { binding: 'REGION', store_id: 'local', secret_name: 'REGION' },
    ]);
  });

  it('binds nothing for an app without server env values', async () => {
    const build = await createBuild();
    expect(writeWorkerdOutput(build.root, build)).toEqual([]);
    expect(
      JSON.parse(await readFile(join(build.output, 'wrangler.json'), 'utf8')),
    ).not.toHaveProperty('secrets_store_secrets');
  });

  it('gives a Worker that revalidates pages the KV namespace in which it keeps them', async () => {
    const build = await createBuild();
    writeWorkerdOutput(build.root, build, [], true);
    expect(
      JSON.parse(await readFile(join(build.output, 'wrangler.json'), 'utf8')).kv_namespaces,
    ).toEqual([{ binding: 'ISR_CACHE', id: 'ISR_CACHE' }]);
  });

  it('keeps the previous output when the config requires a secret that the entry does not load', async () => {
    const build = await createBuild();
    writeWorkerdOutput(build.root, build);
    const before = await files(build.output);

    await write(join(build.workerDir, 'assets/chunk-def.js'), 'export const chunk = 2;');
    await write(
      join(build.workerDir, 'wrangler.json'),
      JSON.stringify({ ...builtConfig, secrets: { required: ['API_TOKEN', 'SESSION_KEY'] } }),
    );
    // The app would read a binding where it expects the value.
    expect(() => writeWorkerdOutput(build.root, build, ['API_TOKEN', 'LOG_LEVEL'])).toThrow(
      'workerd: the Worker entry of this build does not load the server env values that its config requires: SESSION_KEY.',
    );
    expect(() => writeWorkerdOutput(build.root, build)).toThrow('API_TOKEN, SESSION_KEY.');
    expect(await files(build.output)).toEqual(before);
  });

  it('keeps the previous output when workerd could not tell two server env values apart', async () => {
    const build = await createBuild();
    writeWorkerdOutput(build.root, build);
    const before = await files(build.output);

    await write(join(build.workerDir, 'assets/chunk-def.js'), 'export const chunk = 2;');
    expect(() => writeWorkerdOutput(build.root, build, ['Token', 'TOKEN'])).toThrow(
      `env: target: 'workerd' cannot tell the server values Token, TOKEN apart. workerd reads each of them from the environment variable TOKEN.`,
    );
    expect(await files(build.output)).toEqual(before);
  });

  it('leaves the build it reads unchanged', async () => {
    const build = await createBuild();
    const before = await files(join(build.root, 'dist'));
    writeWorkerdOutput(build.root, build);
    expect(await files(join(build.root, 'dist'))).toEqual(before);
    expect(JSON.parse(await readFile(join(build.workerDir, 'wrangler.json'), 'utf8'))).toEqual(
      builtConfig,
    );
  });

  it('replaces its three entries on a rebuild and keeps the state workerd wrote', async () => {
    const build = await createBuild();
    writeWorkerdOutput(build.root, build);
    const state = join(build.output, '.cloudflare/state/workerd/v1/kv/KVNamespace/metadata.sqlite');
    await write(state, 'stored data');
    await write(join(build.output, 'notes.txt'), 'kept');

    // The next build has other chunk names and no longer has `hello.txt`.
    await rm(join(build.workerDir, 'assets/chunk-abc.js'));
    await write(join(build.workerDir, 'assets/chunk-def.js'), 'export const chunk = 2;');
    await rm(join(build.clientDir, 'hello.txt'));
    await write(join(build.clientDir, 'bye.txt'), 'bye');
    await write(
      join(build.workerDir, 'wrangler.json'),
      JSON.stringify({ ...builtConfig, compatibility_date: '2026-04-01' }),
    );
    writeWorkerdOutput(build.root, build);

    expect(await files(join(build.output, 'worker'))).toEqual(['assets/chunk-def.js', 'index.js']);
    expect(await files(join(build.output, 'assets'))).toEqual([
      '.vite/manifest.json',
      '_headers',
      'assets/pages-client-abc.js',
      'bye.txt',
    ]);
    expect(
      JSON.parse(await readFile(join(build.output, 'wrangler.json'), 'utf8')).compatibility_date,
    ).toBe('2026-04-01');
    expect(await readFile(state, 'utf8')).toBe('stored data');
    expect(await readFile(join(build.output, 'notes.txt'), 'utf8')).toBe('kept');
  });

  it('keeps the previous output when the config has a field it cannot write', async () => {
    const build = await createBuild();
    writeWorkerdOutput(build.root, build);
    const before = await files(build.output);

    await write(join(build.workerDir, 'assets/chunk-def.js'), 'export const chunk = 2;');
    await write(
      join(build.workerDir, 'wrangler.json'),
      JSON.stringify({ ...builtConfig, limits: { cpu_ms: 50 } }),
    );
    expect(() => writeWorkerdOutput(build.root, build)).toThrow(
      `workerd: the Worker config field "limits" requires target: "cloudflare". It is not available with target: 'workerd'.`,
    );
    expect(await files(build.output)).toEqual(before);
  });

  it('writes nothing for a first build whose config has a field it cannot write', async () => {
    const build = await createBuild({ ...builtConfig, d1_databases: [{ binding: 'DB' }] });
    expect(() => writeWorkerdOutput(build.root, build)).toThrow('"d1_databases"');
    expect(await pathExists(build.output)).toBe(false);
  });

  it('creates an empty assets directory for an app without a client build', async () => {
    const build = await createBuild();
    await rm(build.clientDir, { recursive: true });
    writeWorkerdOutput(build.root, build);
    expect(await readdir(join(build.output, 'assets'))).toEqual([]);
    expect(await files(join(build.output, 'worker'))).toContain('index.js');
  });

  // Creating a symbolic link needs a privilege on Windows.
  it.skipIf(process.platform === 'win32')('copies the files that links point to', async () => {
    const build = await createBuild();
    await write(join(build.root, 'shared/logo.svg'), '<svg/>');
    await symlink(join(build.root, 'shared/logo.svg'), join(build.clientDir, 'logo.svg'));
    await symlink(join(build.root, 'shared'), join(build.clientDir, 'shared'));
    writeWorkerdOutput(build.root, build);

    await Promise.all(
      ['assets/logo.svg', 'assets/shared', 'assets/shared/logo.svg'].map(async (path) => {
        expect((await lstat(join(build.output, path))).isSymbolicLink(), path).toBe(false);
      }),
    );
    expect(await readFile(join(build.output, 'assets/shared/logo.svg'), 'utf8')).toBe('<svg/>');
  });
});

describe('workerdServerEnvHint', () => {
  it('names the variable of each server env value and marks the required ones', () => {
    expect(
      workerdServerEnvHint([
        { key: 'API_TOKEN', required: true },
        { key: 'logLevel', required: false },
      ]),
    ).toBe(
      'workerd reads the server values of the app from its environment: API_TOKEN (required), LOGLEVEL',
    );
  });

  it('is absent for an app without server env values', () => {
    expect(workerdServerEnvHint([])).toBeUndefined();
  });
});
