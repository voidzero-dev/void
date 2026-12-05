import { EventEmitter } from 'node:events';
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
import { stripVTControlCharacters } from 'node:util';
import type { ViteDevServer } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  findWorkerdBuildProblems,
  findWorkerdOutputDirectoryProblems,
  findWorkerdUnsupportedDevFields,
  findWorkerdUnsupportedFeatures,
  rolldownOutputDirectories,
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

/**
 * The root of an app that does not exist, so its paths are compared as they are written. It is
 * below the temporary directory: macOS mounts `/home` on demand, and looks every name up there.
 */
const APP = join(tmpdir(), 'void-workerd-app-that-does-not-exist');

/**
 * False where the file system takes names that differ only in the case of their letters for one
 * name, as the default volumes of macOS and Windows do.
 */
const CASE_COUNTS = (() => {
  const probe = mkdtempSync(join(tmpdir(), 'void-workerd-CASE-'));
  try {
    return !existsSync(probe.replace('void-workerd-CASE-', 'VOID-WORKERD-case-'));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
})();

const supported: WorkerdTargetFacts = {
  root: APP,
  framework: undefined,
  output: undefined,
  usesDatabase: false,
  hasDatabaseDirectory: false,
  dialect: 'sqlite',
  authEnabled: false,
  usesEmail: false,
  hasInboundEmail: false,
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
      'server env values whose names differ only in case',
      { serverEnvKeys: ['API_KEY', 'LOG_LEVEL', 'Api_Key', 'api_key'] },
      `env: target: 'workerd' cannot tell the server values API_KEY, Api_Key, api_key apart. workerd reads each of them from the environment variable WORKERD_SECRET_API_KEY.`,
    ],
    [
      'a server env value that no environment variable can name',
      { serverEnvKeys: ['API_TOKEN', 'api-key'] },
      `env: target: 'workerd' cannot pass the server value "api-key" to the app. workerd reads it from an environment variable, so its name can have only letters, digits and underscores.`,
    ],
    [
      'an output directory in which the build of the target would be written',
      { outputDirectories: [{ environment: 'void_worker', directory: '.void/workerd/worker' }] },
      `output: target: 'workerd' keeps its build and the data of the app in .void/workerd/. The output directory of the "void_worker" environment (".void/workerd/worker") must neither hold that directory nor lie in it. Set another directory as build.outDir or environments.void_worker.build.outDir in the Vite config.`,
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
      root: APP,
      framework: 'astro',
      output: 'static',
      usesDatabase: true,
      hasDatabaseDirectory: false,
      dialect: 'sqlite',
      authEnabled: true,
      usesEmail: true,
      hasInboundEmail: false,
      serverEnvKeys: ['api.key', 'TOKEN', 'token'],
      outputDirectories: [
        { environment: 'void_worker', directory: '.void/workerd' },
        { environment: 'client', directory: 'dist/client' },
      ],
    });
    expect(problems.map((problem) => problem.slice(0, problem.indexOf(':')))).toEqual([
      'framework',
      'static',
      'db',
      'auth',
      'email',
      'env',
      'env',
      'output',
    ]);
    for (const problem of problems.slice(0, 5)) {
      expect(problem).toMatch(/not available with target: 'workerd'\.$/);
    }
    for (const problem of problems.slice(5, 7)) {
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
    ['.void/workerd/.wrangler', '.void/workerd/.wrangler/state'],
    ['a directory of its own in .void/workerd', '.void/workerd/dist/ssr'],
    ['a path that is not normalized', 'dist/../.void/workerd/worker/'],
  ])('refuses %s as an output directory', (_title, path) => {
    const problems = findWorkerdOutputDirectoryProblems(APP, directory(path));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(
      `The output directory of the "void_worker" environment (${JSON.stringify(path === '' ? '.' : path)}) must neither hold that directory nor lie in it.`,
    );
  });

  it('names each environment whose output directory it refuses, and the setting to change', () => {
    expect(
      findWorkerdOutputDirectoryProblems(APP, [
        { environment: 'void_worker', directory: 'dist/ssr' },
        { environment: 'client', directory: '.void/workerd/client' },
      ]),
    ).toEqual([
      `output: target: 'workerd' keeps its build and the data of the app in .void/workerd/. The output directory of the "client" environment (".void/workerd/client") must neither hold that directory nor lie in it. Set another directory as build.outDir or environments.client.build.outDir in the Vite config.`,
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
      `output: target: 'workerd' keeps its build and the data of the app in .void/workerd/. The output directory of the "client" environment (".void/workerd") must neither hold that directory nor lie in it. Set another directory as build.rolldownOptions.output.dir or environments.client.build.rolldownOptions.output.dir in the Vite config.`,
    ]);
  });

  // A path can name the directory of the output without looking like it. The directories are
  // then compared as the file system has them, which only a real one can tell.
  describe('in a file system', () => {
    const roots: Array<string> = [];
    afterEach(() =>
      roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })),
    );

    /** An app root, with the data of an app that ran before unless `ran` is false. */
    function createApp(ran = true): string {
      const root = mkdtempSync(join(tmpdir(), 'void-workerd-directories-'));
      roots.push(root);
      mkdirSync(join(root, ran ? '.void/workerd/.wrangler/state' : '.void'), { recursive: true });
      mkdirSync(join(root, 'dist'));
      return root;
    }

    const refused = (path: string): Array<unknown> => [
      expect.stringContaining(
        `The output directory of the "void_worker" environment (${JSON.stringify(path)}) must neither hold that directory nor lie in it.`,
      ),
    ];

    it('accepts the usual directories of an app, also below a root that is itself a link', () => {
      // The temporary directory of macOS is a link (/var to /private/var).
      const root = createApp();
      for (const path of ['dist/ssr', 'dist/client', '.void/ssr', 'missing/deeper/dist']) {
        expect(findWorkerdOutputDirectoryProblems(root, directory(path)), path).toEqual([]);
      }
    });

    // Creating a symbolic link needs a privilege on Windows.
    describe.skipIf(process.platform === 'win32')('with links', () => {
      it('refuses a directory that a link leads into the output', () => {
        const root = createApp();
        symlinkSync(join(root, '.void'), join(root, 'state'));
        symlinkSync(join(root, '.void/workerd'), join(root, 'served'));
        for (const path of ['state/workerd', 'state/workerd/worker', 'served', 'served/assets']) {
          expect(findWorkerdOutputDirectoryProblems(root, directory(path)), path).toEqual(
            refused(path),
          );
        }
        // A link to another directory of the app leads nowhere near the output.
        symlinkSync(join(root, 'dist'), join(root, 'out'));
        expect(findWorkerdOutputDirectoryProblems(root, directory('out/ssr'))).toEqual([]);
        expect(findWorkerdOutputDirectoryProblems(root, directory('state/ssr'))).toEqual([]);
      });

      it('refuses such a directory before the first build, when only .void/ exists', () => {
        const root = createApp(false);
        symlinkSync(join(root, '.void'), join(root, 'state'));
        expect(findWorkerdOutputDirectoryProblems(root, directory('state/workerd'))).toEqual(
          refused('state/workerd'),
        );
      });

      it('refuses the directory that the output is a link to, and one that holds the link', () => {
        const root = createApp(false);
        mkdirSync(join(root, 'volume/app/.wrangler'), { recursive: true });
        symlinkSync(join(root, 'volume/app'), join(root, '.void/workerd'));
        for (const path of ['volume/app', 'volume/app/worker', 'volume', '.void']) {
          expect(findWorkerdOutputDirectoryProblems(root, directory(path)), path).toEqual(
            refused(path),
          );
        }
        expect(findWorkerdOutputDirectoryProblems(root, directory('volume/other'))).toEqual([]);
      });
    });

    // The default volumes of macOS and Windows take names that differ in case for one name.
    describe('with a name in another case', () => {
      it.skipIf(CASE_COUNTS)('refuses it where the file system takes it for the output', () => {
        const root = createApp();
        for (const path of ['.void/WORKERD', '.VOID/workerd/worker', '.Void/Workerd/Assets/x']) {
          expect(findWorkerdOutputDirectoryProblems(root, directory(path)), path).toEqual(
            refused(path),
          );
        }
        expect(findWorkerdOutputDirectoryProblems(root, directory('.VOID/ssr'))).toEqual([]);
      });

      it.skipIf(!CASE_COUNTS)('accepts it where it names a directory of its own', () => {
        const root = createApp();
        mkdirSync(join(root, '.void/WORKERD'));
        expect(findWorkerdOutputDirectoryProblems(root, directory('.void/WORKERD'))).toEqual([]);
      });
    });
  });
});

describe('rolldownOutputDirectories', () => {
  /** Vite's resolved config of an app at `root`, with the output options of each environment. */
  function resolved(outputs: Record<string, unknown>, root = APP) {
    return {
      root,
      environments: Object.fromEntries(
        Object.entries(outputs).map(([name, output]) => [
          name,
          { build: { outDir: `.cloudflare/output/${name}`, rolldownOptions: { output } } },
        ]),
      ),
    } as unknown as Parameters<typeof rolldownOutputDirectories>[1];
  }

  it('finds none in a config that leaves each build in build.outDir', () => {
    const config = resolved({
      client: undefined,
      void_worker: { entryFileNames: '[name].js' },
      ssr: [{ format: 'es' }, { format: 'cjs' }],
    });
    expect(rolldownOutputDirectories(APP, config, ['client', 'void_worker', 'ssr'])).toEqual([]);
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
    expect(rolldownOutputDirectories(APP, config, ['void_worker', 'client'])).toEqual([
      { environment: 'void_worker', directory: 'out/a', setting: 'rolldownOptions.output.dir' },
      { environment: 'void_worker', directory: 'out/b', setting: 'rolldownOptions.output.dir' },
      {
        environment: 'void_worker',
        directory: '../outside',
        setting: 'rolldownOptions.output.dir',
      },
      { environment: 'client', directory: '.void/workerd', setting: 'rolldownOptions.output.dir' },
    ]);
  });

  it('reads only the environments that are asked for, each once', () => {
    const config = resolved({ client: { dir: 'out/client' }, ssr: { dir: '.void/workerd' } });
    // A build of a Void app does not build the `ssr` environment.
    expect(rolldownOutputDirectories(APP, config, ['client', 'client', 'missing'])).toEqual([
      { environment: 'client', directory: 'out/client', setting: 'rolldownOptions.output.dir' },
    ]);
  });

  it('resolves a dir from the root of the Vite config, as Vite does', () => {
    const config = resolved({ client: { dir: '../.void/workerd' } }, `${APP}/web`);
    expect(rolldownOutputDirectories(APP, config, ['client'])).toEqual([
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
 * the values that `config` has for them, and to whose build Void adds the fields `inferred` and
 * the KV namespace and R2 bucket `storage`. Unless `storage` is given, a build adds the ones
 * that the dev server has and the app's own config does not set: the files of both use them.
 */
function dev(
  config: Record<string, unknown>,
  {
    declared = [],
    inferred = [],
    storage,
  }: {
    declared?: Array<string>;
    inferred?: Array<string>;
    storage?: WorkerdDevWorkerConfig['storage'];
  } = {},
): WorkerdDevWorkerConfig {
  const added = Object.fromEntries(
    ['kv_namespaces', 'r2_buckets'].flatMap((field) =>
      declared.includes(field) || config[field] === undefined ? [] : [[field, config[field]]],
    ),
  );
  return {
    config,
    declared: Object.fromEntries(declared.map((field) => [field, config[field]])),
    inferred: new Set(inferred),
    storage: storage ?? added,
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
        storage: {},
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
        storage: {},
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

  it('names a Workflow that workerd could not name after its binding, last', () => {
    const binding = `WORKFLOW_${'A'.repeat(56)}`;
    const problems = findWorkerdBuildProblems(
      supported,
      dev(
        { ...browser, workflows: [{ name: 'my-app_a', binding, class_name: 'AWorkflow' }] },
        { inferred: ['browser'] },
      ),
    );
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('the Worker config field "browser"');
    expect(problems[1]).toBe(
      `workflows: target: 'workerd' cannot keep the instances of the Workflow with the binding "${binding}". workerd keeps them under the name of the binding, which can have up to 64 letters, digits, underscores and hyphens. Rename the file of the Workflow in workflows/, or set a shorter name in its definition.`,
    );
  });

  it('names the bindings that share data and the queue with two consumers, which the build refuses', () => {
    const problems = findWorkerdBuildProblems(
      supported,
      dev(
        {
          ...devConfig,
          kv_namespaces: [
            { binding: 'KV', id: 'shared' },
            { binding: 'CACHE', id: 'shared' },
          ],
          queues: {
            producers: [{ queue: 'jobs', binding: 'QUEUE_JOBS' }],
            consumers: [{ queue: 'jobs' }, { queue: 'jobs', dead_letter_queue: 'jobs-dlq' }],
          },
        },
        { declared: ['kv_namespaces'] },
      ),
    );
    expect(problems.map((problem) => problem.slice(0, problem.indexOf('.')))).toEqual([
      `kv: target: 'workerd' cannot give the bindings "KV" and "CACHE" the one KV namespace that they share ("shared")`,
      `queues: target: 'workerd' cannot run the queue "jobs" with 2 consumers`,
    ]);
  });

  // Void adds a KV namespace and an R2 bucket for the files that use `void/kv` and
  // `void/storage`, with the identifiers `local` and `default`. The dev server reads the files
  // of the dev environment and a build those of production (`.dev.ts`, `.prod.ts`).
  describe('with a binding of the app that shares the data of one that Void adds', () => {
    const archive = { binding: 'ARCHIVE', bucket_name: 'default' };
    const storage = { binding: 'STORAGE', bucket_name: 'default' };
    const cache = { binding: 'CACHE', id: 'local' };
    const kv = { binding: 'KV', id: 'local' };
    const shared = [
      `storage: target: 'workerd' cannot give the bindings "STORAGE" and "ARCHIVE" the one R2 bucket that they share ("default")`,
      `kv: target: 'workerd' cannot give the bindings "KV" and "CACHE" the one KV namespace that they share ("local")`,
    ];
    const starts = (problems: Array<string>) =>
      problems.map((problem) => problem.slice(0, problem.indexOf('.'))).sort();

    it('names them when the files of the dev server and of a build use the binding', () => {
      const config = { ...devConfig, kv_namespaces: [kv, cache], r2_buckets: [storage, archive] };
      const problems = findWorkerdBuildProblems(
        supported,
        dev(config, {
          declared: ['kv_namespaces', 'r2_buckets'],
          storage: { kv_namespaces: [kv], r2_buckets: [storage] },
        }),
      );
      // The app's own config has only its own bindings.
      expect(starts(problems)).toEqual([...shared].sort());
    });

    it('names them when only the files of a build use the binding, which the dev server lacks', () => {
      const problems = findWorkerdBuildProblems(supported, {
        config: { ...devConfig, kv_namespaces: [cache], r2_buckets: [archive] },
        declared: { kv_namespaces: [cache], r2_buckets: [archive] },
        inferred: new Set(),
        storage: { kv_namespaces: [kv], r2_buckets: [storage] },
      });
      expect(starts(problems)).toEqual([...shared].sort());
    });

    it('names nothing when only the files of the dev server use the binding, which a build lacks', () => {
      expect(
        findWorkerdBuildProblems(supported, {
          config: { ...devConfig, kv_namespaces: [kv, cache], r2_buckets: [storage, archive] },
          declared: { kv_namespaces: [cache], r2_buckets: [archive] },
          inferred: new Set(),
          storage: {},
        }),
      ).toEqual([]);
    });

    it('names nothing for an app without bindings of its own, whoever uses the two', () => {
      for (const added of [
        {},
        { kv_namespaces: [kv] },
        { kv_namespaces: [kv], r2_buckets: [storage] },
      ]) {
        expect(
          findWorkerdBuildProblems(supported, {
            config: devConfig,
            declared: {},
            inferred: new Set(),
            storage: added,
          }),
        ).toEqual([]);
      }
    });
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
    expect(problems[0]).toMatch(/^output: target: 'workerd' keeps its build/);
  });

  it('names a server env value that workerd cannot read, which the dev server still serves', () => {
    expect(
      findWorkerdBuildProblems(
        { ...supported, serverEnvKeys: ['TOKEN', 'token'] },
        dev({ ...devConfig, secrets: { required: ['TOKEN', 'token'] } }),
      ),
    ).toEqual([
      `env: target: 'workerd' cannot tell the server values TOKEN, token apart. workerd reads each of them from the environment variable WORKERD_SECRET_TOKEN.`,
    ]);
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
    const resolved: Array<unknown> = [];
    const plugin = workerdDevWarningPlugin((config) => {
      resolved.push(config);
      return problems;
    });
    expect(plugin.apply).toBe('serve');
    const configureServer = getHookHandler(plugin.configureServer);
    void configureServer.call({} as ThisParameterType<typeof configureServer>, server);
    expect(log).not.toHaveBeenCalled();
    httpServer.emit('listening');
    vi.runAllTimers();
    // The problems are those of the config that Vite resolved for this server.
    expect(resolved).toEqual(plugins.length === 0 ? [server.config] : []);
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

  it('binds the server env values that the Worker entry loads, the required ones first', () => {
    const build = createBuild({ ...builtConfig, secrets: { required: ['API_TOKEN'] } });
    const values = writeWorkerdOutput(build.root, build, ['LOG_LEVEL', 'API_TOKEN', 'REGION']);

    expect(values).toEqual([
      { key: 'API_TOKEN', required: true },
      { key: 'LOG_LEVEL', required: false },
      { key: 'REGION', required: false },
    ]);
    const written = JSON.parse(readFileSync(join(build.output, 'wrangler.json'), 'utf8'));
    expect(written.secrets).toBeUndefined();
    expect(written.secrets_store_secrets).toEqual([
      { binding: 'API_TOKEN', store_id: 'local', secret_name: 'API_TOKEN' },
      { binding: 'LOG_LEVEL', store_id: 'local', secret_name: 'LOG_LEVEL' },
      { binding: 'REGION', store_id: 'local', secret_name: 'REGION' },
    ]);
  });

  it('binds nothing for an app without server env values', () => {
    const build = createBuild();
    expect(writeWorkerdOutput(build.root, build)).toEqual([]);
    expect(
      JSON.parse(readFileSync(join(build.output, 'wrangler.json'), 'utf8')),
    ).not.toHaveProperty('secrets_store_secrets');
  });

  it('keeps the previous output when the config requires a secret that the entry does not load', () => {
    const build = createBuild();
    writeWorkerdOutput(build.root, build);
    const before = files(build.output);

    write(join(build.workerDir, 'assets/chunk-def.js'), 'export const chunk = 2;');
    write(
      join(build.workerDir, 'wrangler.json'),
      JSON.stringify({ ...builtConfig, secrets: { required: ['API_TOKEN', 'SESSION_KEY'] } }),
    );
    // The app would read a binding where it expects the value.
    expect(() => writeWorkerdOutput(build.root, build, ['API_TOKEN', 'LOG_LEVEL'])).toThrow(
      'workerd: the Worker entry of this build does not load the server env values that its config requires: SESSION_KEY.',
    );
    expect(() => writeWorkerdOutput(build.root, build)).toThrow('API_TOKEN, SESSION_KEY.');
    expect(files(build.output)).toEqual(before);
  });

  it('keeps the previous output when workerd could not tell two server env values apart', () => {
    const build = createBuild();
    writeWorkerdOutput(build.root, build);
    const before = files(build.output);

    write(join(build.workerDir, 'assets/chunk-def.js'), 'export const chunk = 2;');
    expect(() => writeWorkerdOutput(build.root, build, ['Token', 'TOKEN'])).toThrow(
      `env: target: 'workerd' cannot tell the server values Token, TOKEN apart. workerd reads each of them from the environment variable WORKERD_SECRET_TOKEN.`,
    );
    expect(files(build.output)).toEqual(before);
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
      JSON.stringify({ ...builtConfig, limits: { cpu_ms: 50 } }),
    );
    expect(() => writeWorkerdOutput(build.root, build)).toThrow(
      `workerd: the Worker config field "limits" requires target: "cloudflare". It is not available with target: 'workerd'.`,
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

  it.each<[string, string, string, ((root: string) => void)?]>([
    ['the output itself', '.void/workerd', 'dist/client'],
    ['the directory of the Worker in the output', '.void/workerd/worker', 'dist/client'],
    ['the directory of the assets in the output', 'dist/ssr', '.void/workerd/assets'],
    ['a directory that holds the output', '.void', 'dist/client'],
    // The paths below do not look like the output, and the file system has them in it. The
    // guard of a build cannot tell while such a directory does not exist yet.
    ...(process.platform === 'win32'
      ? []
      : ([
          [
            'a directory that a link leads into the output',
            'state/workerd/worker',
            'dist/client',
            (root) => symlinkSync(join(root, '.void'), join(root, 'state')),
          ],
        ] satisfies Array<[string, string, string, (root: string) => void]>)),
    ...(CASE_COUNTS
      ? []
      : ([
          ['the output under a name in another case', '.void/WORKERD/worker', 'dist/client'],
        ] satisfies Array<[string, string, string]>)),
  ])(
    'writes nothing from a build in %s, and keeps the output and the state workerd wrote',
    (_title, workerPath, clientPath, prepare) => {
      const build = createBuild();
      writeWorkerdOutput(build.root, build);
      const state = join(build.output, '.wrangler/state/workerd/kv/KVNamespace/metadata.sqlite');
      write(state, 'stored data');
      const before = files(build.output);
      prepare?.(build.root);

      const source = {
        workerDir: join(build.root, workerPath),
        clientDir: join(build.root, clientPath),
      };
      // What a build would have left where it wrote its Worker.
      write(join(source.workerDir, 'wrangler.json'), JSON.stringify(builtConfig));
      write(join(source.workerDir, 'index.js'), 'export default {};');
      const withBuild = files(build.output);
      expect(() => writeWorkerdOutput(build.root, source)).toThrow(
        'workerd: cannot write .void/workerd/ from a build output that holds it or lies in it: ',
      );
      // No file is removed, and none is copied into itself.
      expect(files(build.output)).toEqual(withBuild);
      expect(withBuild).toEqual(expect.arrayContaining(before));
      expect(readFileSync(state, 'utf8')).toBe('stored data');
    },
  );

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

describe('workerdServerEnvHint', () => {
  it('names the variable of each server env value and marks the required ones', () => {
    expect(
      workerdServerEnvHint([
        { key: 'API_TOKEN', required: true },
        { key: 'logLevel', required: false },
      ]),
    ).toBe(
      'workerd reads the server values of the app from its environment: WORKERD_SECRET_API_TOKEN (required), WORKERD_SECRET_LOGLEVEL',
    );
  });

  it('is absent for an app without server env values', () => {
    expect(workerdServerEnvHint([])).toBeUndefined();
  });
});
