import { describe, expect, it } from 'vite-plus/test';
import {
  deriveWorkerdConfig,
  findUnsupportedWorkerdFields,
  findWorkerdQueueConsumerProblems,
  findWorkerdResourceProblems,
  findWorkerdServerEnvKeyProblems,
  findWorkerdSharedDataProblems,
  findWorkerdWorkflowNameProblems,
  unsupportedWorkerdFieldsMessage,
  workerdServerEnvKeys,
  workerdServerEnvVariable,
} from '../../src/workerd-config.ts';

/** The `dist/ssr/wrangler.json` of an app with a Durable Object, KV and R2. */
const built = {
  durable_objects: { bindings: [{ name: 'COUNTER', class_name: 'CounterDurableObject' }] },
  migrations: [{ tag: 'void-durable-counter-v1', new_sqlite_classes: ['CounterDurableObject'] }],
  compatibility_flags: ['nodejs_als'],
  compatibility_date: '2026-03-24',
  main: 'index.js',
  assets: {
    binding: 'ASSETS',
    not_found_handling: 'none',
    run_worker_first: ['/**', '!/assets/pages-client-DgJiIKHV.js'],
    directory: '../client',
  },
  kv_namespaces: [{ binding: 'KV', id: 'local' }],
  r2_buckets: [{ binding: 'STORAGE', bucket_name: 'default' }],
  name: 'playground-workerd-app',
  no_bundle: true,
  rules: [{ type: 'ESModule', globs: ['**/*.js', '**/*.mjs'] }],
};

const minimal = { name: 'app', main: 'index.js', no_bundle: true };

describe('deriveWorkerdConfig', () => {
  it('derives the config of a built app, in a stable field order', () => {
    // Compared as text, because the order of the fields is part of the output.
    expect(JSON.stringify(deriveWorkerdConfig(built), null, 2)).toBe(
      JSON.stringify(
        {
          name: 'app',
          main: 'worker/index.js',
          compatibility_date: '2026-03-24',
          compatibility_flags: ['nodejs_als'],
          no_bundle: true,
          assets: {
            binding: 'ASSETS',
            directory: 'assets',
            not_found_handling: 'none',
            run_worker_first: ['/**', '!/assets/pages-client-DgJiIKHV.js'],
          },
          durable_objects: {
            bindings: [{ name: 'COUNTER', class_name: 'CounterDurableObject' }],
          },
          migrations: [
            { tag: 'void-durable-counter-v1', new_sqlite_classes: ['CounterDurableObject'] },
          ],
          kv_namespaces: [{ binding: 'KV', id: 'KV' }],
          r2_buckets: [{ binding: 'STORAGE', bucket_name: 'STORAGE' }],
        },
        null,
        2,
      ),
    );
  });

  it('writes the fields workerd reads without changing them', () => {
    const fields = {
      compatibility_date: '2026-03-24',
      compatibility_flags: ['nodejs_compat'],
      no_bundle: true,
      vars: { GREETING: 'hello', NESTED: { a: [1, 2] } },
      durable_objects: { bindings: [{ name: 'ROOM', class_name: 'Room' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['Room'] }],
    };
    const derived = deriveWorkerdConfig({ ...fields, name: 'app', main: 'index.js' });
    expect(derived).toEqual({ ...fields, name: 'app', main: 'worker/index.js' });
  });

  describe('the identifiers under which workerd keeps data', () => {
    it('gives the Worker one name, whatever the app is called on Cloudflare', () => {
      // workerd keeps the data of a Durable Object class under the name of the Worker.
      for (const name of ['my-app', 'renamed-for-cloudflare', undefined]) {
        expect(deriveWorkerdConfig({ ...minimal, name }).name).toBe('app');
      }
      expect(Object.keys(deriveWorkerdConfig({ main: 'index.js', no_bundle: true }))).toEqual([
        'name',
        'main',
        'no_bundle',
      ]);
    });

    it('names each KV namespace and R2 bucket after its binding, not its Cloudflare resource', () => {
      const placeholders = deriveWorkerdConfig({
        ...minimal,
        kv_namespaces: [{ binding: 'KV', id: 'local' }],
        r2_buckets: [{ binding: 'STORAGE', bucket_name: 'default' }],
      });
      // The same app, once it has resources on Cloudflare.
      const deployed = deriveWorkerdConfig({
        ...minimal,
        kv_namespaces: [{ binding: 'KV', id: '0f2ac74b498b48028cb68387c421e279' }],
        r2_buckets: [{ binding: 'STORAGE', bucket_name: 'my-app-production' }],
      });
      const local = {
        kv_namespaces: [{ binding: 'KV', id: 'KV' }],
        r2_buckets: [{ binding: 'STORAGE', bucket_name: 'STORAGE' }],
      };
      expect(placeholders).toMatchObject(local);
      expect(deployed).toMatchObject(local);
    });

    it('keeps the bindings apart and their other keys, in the order of the config', () => {
      const derived = deriveWorkerdConfig({
        ...minimal,
        kv_namespaces: [
          { binding: 'CACHE', id: 'cache-id', preview_id: 'preview' },
          { binding: 'SESSIONS', remote: true },
        ],
        r2_buckets: [{ jurisdiction: 'eu', bucket_name: 'files', binding: 'FILES' }],
      });
      expect(JSON.stringify(derived.kv_namespaces)).toBe(
        JSON.stringify([
          { binding: 'CACHE', id: 'CACHE', preview_id: 'preview' },
          { binding: 'SESSIONS', remote: true, id: 'SESSIONS' },
        ]),
      );
      expect(JSON.stringify(derived.r2_buckets)).toBe(
        JSON.stringify([{ jurisdiction: 'eu', bucket_name: 'FILES', binding: 'FILES' }]),
      );
    });

    it('leaves an entry without a binding to workerd, which refuses it', () => {
      const derived = deriveWorkerdConfig({
        ...minimal,
        kv_namespaces: [{ id: 'cache-id' }, 'KV'],
        r2_buckets: 'files',
        workflows: [{ name: 'my-app_greet', class_name: 'GreetWorkflow' }, 'greet'],
      });
      expect(derived.kv_namespaces).toEqual([{ id: 'cache-id' }, 'KV']);
      expect(derived.r2_buckets).toBe('files');
      expect(derived.workflows).toEqual([
        { name: 'my-app_greet', class_name: 'GreetWorkflow' },
        'greet',
      ]);
    });

    it('names each Workflow after its binding, not after the Worker on Cloudflare', () => {
      const workflow = { binding: 'WORKFLOW_GREET', class_name: 'GreetWorkflow' };
      // workerd keeps the instances of a Workflow under its name.
      for (const name of [
        // What a build writes: the name of the Worker, then the name of the file.
        'my-app_greet',
        'renamed-for-cloudflare_greet',
        // What `cloudflare.workflows` sets, to use a Workflow that the account already has.
        'greet-production',
      ]) {
        expect(
          deriveWorkerdConfig({ ...minimal, workflows: [{ name, ...workflow }] }).workflows,
        ).toEqual([{ name: 'WORKFLOW_GREET', ...workflow }]);
      }
    });

    it('keeps the Workflows apart and their other keys, in the order of the config', () => {
      const derived = deriveWorkerdConfig({
        ...minimal,
        workflows: [
          { binding: 'WORKFLOW_GREET', name: 'app_greet', class_name: 'GreetWorkflow' },
          { class_name: 'ImportWorkflow', limits: { steps: 2000 }, binding: 'WORKFLOW_IMPORT' },
        ],
      });
      expect(JSON.stringify(derived.workflows)).toBe(
        JSON.stringify([
          { binding: 'WORKFLOW_GREET', name: 'WORKFLOW_GREET', class_name: 'GreetWorkflow' },
          {
            class_name: 'ImportWorkflow',
            limits: { steps: 2000 },
            binding: 'WORKFLOW_IMPORT',
            name: 'WORKFLOW_IMPORT',
          },
        ]),
      );
    });

    it('fails on two bindings with one KV namespace or R2 bucket, which would no longer share data', () => {
      // On Cloudflare and in the dev server, what one binding writes the other reads.
      expect(() =>
        deriveWorkerdConfig({
          ...minimal,
          kv_namespaces: [
            { binding: 'KV', id: '0f2ac74b498b48028cb68387c421e279' },
            { binding: 'CACHE', id: '0f2ac74b498b48028cb68387c421e279' },
          ],
        }),
      ).toThrow(
        `kv: target: 'workerd' cannot give the bindings "KV" and "CACHE" the one KV namespace that they share ("0f2ac74b498b48028cb68387c421e279"). workerd keeps the data of each binding under the name of the binding, so each would get data of its own. Use one binding for the KV namespace.`,
      );
      expect(() =>
        deriveWorkerdConfig({
          ...minimal,
          r2_buckets: [
            { binding: 'STORAGE', bucket_name: 'files' },
            { binding: 'UPLOADS', bucket_name: 'files' },
          ],
        }),
      ).toThrow(
        `storage: target: 'workerd' cannot give the bindings "STORAGE" and "UPLOADS" the one R2 bucket that they share ("files").`,
      );
    });

    it.each([
      ['longer than 64 characters', `WORKFLOW_${'A'.repeat(56)}`],
      ['with a character that no Workflow name has', 'WORKFLOW_$GREET'],
    ])('fails on a binding %s, which workerd refuses as a name', (_title, binding) => {
      expect(() =>
        deriveWorkerdConfig({
          ...minimal,
          workflows: [{ name: 'my-app_greet', binding, class_name: 'GreetWorkflow' }],
        }),
      ).toThrow(
        `workflows: target: 'workerd' cannot keep the instances of the Workflow with the binding "${binding}". workerd keeps them under the name of the binding, which can have up to 64 letters, digits, underscores and hyphens. Rename the file of the Workflow in workflows/, or set a shorter name in its definition.`,
      );
    });
  });

  describe('cron triggers, queues and Workflows', () => {
    const triggers = { crons: ['* * * * *', '0 3 * * 1'] };
    const queues = {
      producers: [
        { queue: 'jobs', binding: 'QUEUE_JOBS' },
        { queue: 'mail', binding: 'QUEUE_MAIL', remote: false },
      ],
      consumers: [
        {
          queue: 'jobs',
          max_batch_size: 5,
          max_batch_timeout: 1,
          max_concurrency: 2,
          max_retries: 3,
          retry_delay: 1,
        },
        { queue: 'mail', dead_letter_queue: 'mail-failed' },
      ],
    };
    const workflows = [
      {
        name: 'my-app_greet',
        binding: 'WORKFLOW_GREET',
        class_name: 'GreetWorkflow',
        limits: { steps: 2000 },
        concurrency: 10,
        default_retention: { success_retention: '1 day', error_retention: 86_400_000 },
        jurisdiction: 'eu',
      },
    ];

    it('writes them after the other fields, with every key that workerd reads', () => {
      const derived = deriveWorkerdConfig({ ...built, workflows, queues, triggers }, ['API_TOKEN']);
      expect(Object.keys(derived).slice(-5)).toEqual([
        'r2_buckets',
        'triggers',
        'queues',
        'workflows',
        'secrets_store_secrets',
      ]);
      expect(derived.triggers).toEqual(triggers);
      expect(derived.queues).toEqual(queues);
      expect(derived.workflows).toEqual([{ ...workflows[0], name: 'WORKFLOW_GREET' }]);
    });

    it('shares no object with the config it reads', () => {
      const input = structuredClone({ ...minimal, triggers, queues, workflows });
      const derived = deriveWorkerdConfig(input);
      (derived.triggers as typeof triggers).crons.push('changed');
      (derived.queues as typeof queues).consumers[0].queue = 'changed';
      (derived.workflows as typeof workflows)[0].limits.steps = 1;
      expect(input).toEqual({ ...minimal, triggers, queues, workflows });
    });

    it.each<[string, Record<string, unknown>, Array<string>]>([
      ['triggers', { triggers: { crons: [], timezone: 'UTC' } }, ['triggers.timezone']],
      ['queues', { queues: { producers: [], pull: [] } }, ['queues.pull']],
      [
        'a queue producer',
        { queues: { producers: [{ queue: 'jobs', binding: 'JOBS', delivery_delay: 60 }] } },
        ['queues.producers.delivery_delay'],
      ],
      [
        'a queue consumer',
        { queues: { consumers: [{ queue: 'jobs', type: 'worker', visibility_timeout_ms: 100 }] } },
        ['queues.consumers.type', 'queues.consumers.visibility_timeout_ms'],
      ],
      [
        // workerd reads these two keys, and then does not start.
        'a Workflow',
        {
          workflows: [
            {
              ...workflows[0],
              script_name: 'other-worker',
              schedules: ['0 * * * *'],
              remote: true,
            },
          ],
        },
        ['workflows.script_name', 'workflows.schedules', 'workflows.remote'],
      ],
      [
        'the limits of a Workflow',
        { workflows: [{ ...workflows[0], limits: { steps: 5, cpu_ms: 50 } }] },
        ['workflows.limits.cpu_ms'],
      ],
      [
        'the retention of a Workflow',
        { workflows: [{ ...workflows[0], default_retention: { retention: '1 day' } }] },
        ['workflows.default_retention.retention'],
      ],
    ])('fails on a key of %s that workerd does not read', (_title, fields, names) => {
      expect(findUnsupportedWorkerdFields({ ...minimal, ...fields })).toEqual(names);
      expect(() => deriveWorkerdConfig({ ...minimal, ...fields })).toThrow(
        unsupportedWorkerdFieldsMessage(names),
      );
    });

    it('names a key once that several entries of a list have, after the list', () => {
      expect(
        findUnsupportedWorkerdFields({
          ...minimal,
          queues: {
            consumers: [
              { queue: 'jobs', visibility_timeout_ms: 100 },
              { queue: 'mail' },
              { queue: 'audit', visibility_timeout_ms: 200, type: 'http_pull' },
            ],
          },
        }),
      ).toEqual(['queues.consumers.visibility_timeout_ms', 'queues.consumers.type']);
    });

    it('treats a key without a value as absent', () => {
      const derived = deriveWorkerdConfig({
        ...minimal,
        triggers: { crons: ['* * * * *'], timezone: undefined },
        queues: { consumers: [{ queue: 'jobs', visibility_timeout_ms: undefined }] },
        workflows: [{ ...workflows[0], script_name: undefined }],
      });
      expect(derived.queues).toEqual({ consumers: [{ queue: 'jobs' }] });
      expect(derived.workflows).toEqual([{ ...workflows[0], name: 'WORKFLOW_GREET' }]);
    });

    it('leaves a value of another shape to workerd, which refuses it', () => {
      const fields = { triggers: ['* * * * *'], queues: 'jobs', workflows: 'greet' };
      expect(findUnsupportedWorkerdFields({ ...minimal, ...fields })).toEqual([]);
      expect(deriveWorkerdConfig({ ...minimal, ...fields })).toMatchObject(fields);
    });
  });

  it('does not change the config it reads, and shares no object with it', () => {
    const input = structuredClone(built);
    const derived = deriveWorkerdConfig(input);
    expect(input).toEqual(built);
    (derived.kv_namespaces as Array<{ id: string }>)[0].id = 'changed';
    (derived.assets as { run_worker_first: Array<string> }).run_worker_first.push('/more');
    expect(input).toEqual(built);
  });

  it.each([
    ['index.js', 'worker/index.js'],
    ['./index.js', 'worker/index.js'],
    ['server/entry.mjs', 'worker/server/entry.mjs'],
  ])('moves main %s into the worker directory', (main, expected) => {
    expect(deriveWorkerdConfig({ ...minimal, main }).main).toBe(expected);
  });

  it.each([undefined, '', 42, '/abs/index.js', '../index.js', 'a/../../index.js'])(
    'rejects main %j, which is not inside the Worker output',
    (main) => {
      expect(() => deriveWorkerdConfig({ ...minimal, main })).toThrow(
        /^workerd: target: 'workerd' needs "main" in the Worker config to be a path inside the Worker output/,
      );
    },
  );

  it('points assets at the assets directory and keeps the other keys', () => {
    const assets = {
      base_path: '/app',
      run_worker_first: true,
      not_found_handling: 'single-page-application',
      html_handling: 'drop-trailing-slash',
      directory: '../client',
      binding: 'FILES',
    };
    expect(deriveWorkerdConfig({ ...minimal, assets }).assets).toEqual({
      ...assets,
      directory: 'assets',
    });
    // An app without a client build still has the binding.
    expect(deriveWorkerdConfig({ ...minimal, assets: { binding: 'ASSETS' } }).assets).toEqual({
      binding: 'ASSETS',
      directory: 'assets',
    });
    expect(deriveWorkerdConfig(minimal)).not.toHaveProperty('assets');
  });

  it('rejects assets keys that workerd does not read', () => {
    expect(() =>
      deriveWorkerdConfig({
        ...minimal,
        assets: { binding: 'ASSETS', directory: '../client', jurisdiction: 'eu' },
      }),
    ).toThrow(
      `workerd: the Worker config field "assets.jurisdiction" requires target: "cloudflare". It is not available with target: 'workerd'.`,
    );
    expect(() => deriveWorkerdConfig({ ...minimal, assets: '../client' })).toThrow(
      `needs "assets" in the Worker config to be an object`,
    );
  });

  describe('rules', () => {
    it.each([
      [[{ type: 'ESModule', globs: ['**/*.js', '**/*.mjs'] }]],
      [
        [
          { type: 'ESModule', globs: ['**/*.js'] },
          { type: 'ESModule', globs: ['**/*.mjs'] },
        ],
      ],
      [[]],
    ])('drops %j, which workerd applies without a rule', (rules) => {
      expect(deriveWorkerdConfig({ ...minimal, rules })).toEqual({
        ...minimal,
        main: 'worker/index.js',
      });
    });

    it.each([
      ['a CommonJS rule', true, [{ type: 'CommonJS', globs: ['**/*.js'] }]],
      ['another glob', true, [{ type: 'ESModule', globs: ['**/*.js', '**/*.ts'] }]],
      [
        'a rule beside the default one',
        true,
        [built.rules[0], { type: 'Text', globs: ['**/*.md'] }],
      ],
      ['a rule with fallthrough', true, [{ ...built.rules[0], fallthrough: true }]],
      ['a rule without globs', true, [{ type: 'ESModule' }]],
      ['rules that are not a list', true, { type: 'ESModule', globs: ['**/*.js'] }],
      ['a Worker that workerd would bundle', false, built.rules],
      ['a config without no_bundle', undefined, built.rules],
    ])('keeps the build from losing %s', (_title, noBundle, rules) => {
      expect(() => deriveWorkerdConfig({ ...minimal, no_bundle: noBundle, rules })).toThrow(
        `workerd: the Worker config field "rules" requires target: "cloudflare". It is not available with target: 'workerd'.`,
      );
    });
  });

  it('removes the settings of a deployment to Cloudflare', () => {
    expect(
      deriveWorkerdConfig({
        ...minimal,
        account_id: '0123456789abcdef',
        workers_dev: false,
        routes: [{ pattern: 'example.com/*', zone_name: 'example.com' }],
        route: 'example.com/*',
        observability: { enabled: true },
        targetEnvironment: 'staging',
      }),
    ).toEqual({ ...minimal, main: 'worker/index.js' });
  });

  describe('server env values', () => {
    const bindings = (...keys: Array<string>) =>
      keys.map((key) => ({ binding: key, store_id: 'local', secret_name: key }));

    it('binds the secrets that the config requires, after the other fields', () => {
      const derived = deriveWorkerdConfig({ ...built, secrets: { required: ['API_TOKEN'] } });
      expect(derived).not.toHaveProperty('secrets');
      expect(derived.secrets_store_secrets).toEqual(bindings('API_TOKEN'));
      expect(Object.keys(derived).at(-1)).toBe('secrets_store_secrets');
    });

    it('binds the other server keys of env.ts too, so each can be set where the app runs', () => {
      expect(
        deriveWorkerdConfig({ ...minimal, secrets: { required: ['API_TOKEN', 'SESSION_KEY'] } }, [
          'LOG_LEVEL',
          'SESSION_KEY',
          'API_TOKEN',
          'REGION',
        ]).secrets_store_secrets,
      ).toEqual(bindings('API_TOKEN', 'SESSION_KEY', 'LOG_LEVEL', 'REGION'));
      // An app without required values still has the optional ones.
      expect(deriveWorkerdConfig(minimal, ['LOG_LEVEL']).secrets_store_secrets).toEqual(
        bindings('LOG_LEVEL'),
      );
    });

    it('binds a name once that the config lists twice', () => {
      expect(
        deriveWorkerdConfig({ ...minimal, secrets: { required: ['A', 'B', 'A'] } }, ['B'])
          .secrets_store_secrets,
      ).toEqual(bindings('A', 'B'));
    });

    it('binds nothing without server env values', () => {
      expect(deriveWorkerdConfig(minimal)).not.toHaveProperty('secrets_store_secrets');
      expect(deriveWorkerdConfig({ ...minimal, secrets: { required: [] } })).not.toHaveProperty(
        'secrets_store_secrets',
      );
      expect(deriveWorkerdConfig({ ...minimal, secrets: {} }, [])).not.toHaveProperty(
        'secrets_store_secrets',
      );
    });

    it('never writes a value', () => {
      const derived = deriveWorkerdConfig(
        { ...minimal, vars: { PUBLIC: 'shown' }, secrets: { required: ['API_TOKEN'] } },
        ['LOG_LEVEL'],
      );
      expect(derived.vars).toEqual({ PUBLIC: 'shown' });
      expect(JSON.stringify(derived.secrets_store_secrets)).toBe(
        JSON.stringify(bindings('API_TOKEN', 'LOG_LEVEL')),
      );
    });

    it('fails on names that workerd reads from one variable', () => {
      expect(() =>
        deriveWorkerdConfig({ ...minimal, secrets: { required: ['Api_Key'] } }, ['API_KEY']),
      ).toThrow(
        `env: target: 'workerd' cannot tell the server values Api_Key, API_KEY apart. workerd reads each of them from the environment variable WORKERD_SECRET_API_KEY.`,
      );
    });

    it('fails on a name that no environment variable can have', () => {
      expect(() => deriveWorkerdConfig(minimal, ['api.key'])).toThrow(
        `env: target: 'workerd' cannot pass the server value "api.key" to the app. workerd reads it from an environment variable, so its name can have only letters, digits and underscores.`,
      );
    });

    it.each([
      ['a list', ['API_TOKEN'], 'secrets'],
      ['required names that are not text', { required: ['API_TOKEN', 1] }, 'secrets'],
      ['required names that are not a list', { required: 'API_TOKEN' }, 'secrets'],
      ['another key', { required: ['API_TOKEN'], optional: ['REGION'] }, 'secrets.optional'],
    ])('fails on secrets with %s, which it cannot convert', (_title, secrets, field) => {
      expect(() => deriveWorkerdConfig({ ...minimal, secrets })).toThrow(
        `workerd: the Worker config field "${field}" requires target: "cloudflare". It is not available with target: 'workerd'.`,
      );
    });

    it('fails on a Secrets Store binding of the app, which is not a server env value', () => {
      expect(() =>
        deriveWorkerdConfig({
          ...minimal,
          secrets_store_secrets: [{ binding: 'KEY', store_id: 'store', secret_name: 'key' }],
        }),
      ).toThrow(
        `workerd: the Worker config field "secrets_store_secrets" requires target: "cloudflare". It is not available with target: 'workerd'.`,
      );
    });
  });

  it.each([
    ['d1_databases', [{ binding: 'DB', database_name: 'default', database_id: 'local' }]],
    ['ai', { binding: 'AI' }],
    ['browser', { binding: 'BROWSER' }],
    ['send_email', [{ name: 'SEND_EMAIL' }]],
    ['containers', [{ class_name: 'SandboxV1' }]],
    ['version_metadata', { binding: '__VOID_VERSION_METADATA' }],
    ['limits', { cpu_ms: 50 }],
    // workerd reads these two, but nothing has checked what it does with them.
    ['exports', { GreetWorkflow: { type: 'workflow' } }],
    ['ratelimits', [{ name: 'LIMITER', namespace_id: '1' }]],
    ['$schema', 'node_modules/wrangler/config-schema.json'],
    ['not_a_wrangler_field', true],
  ])('fails on %s, which no list classifies', (field, value) => {
    expect(() => deriveWorkerdConfig({ ...minimal, [field]: value })).toThrow(
      `workerd: the Worker config field "${field}" requires target: "cloudflare". It is not available with target: 'workerd'.`,
    );
  });

  it('names every field it cannot write in one error', () => {
    expect(() =>
      deriveWorkerdConfig({
        ...minimal,
        d1_databases: [{ binding: 'DB' }],
        account_id: '0123456789abcdef',
        limits: { cpu_ms: 50 },
        rules: [{ type: 'Text', globs: ['**/*.md'] }],
        assets: { binding: 'ASSETS', jurisdiction: 'eu' },
        queues: { consumers: [{ queue: 'jobs', visibility_timeout_ms: 1000 }] },
      }),
    ).toThrow(
      `workerd: the Worker config fields "d1_databases", "limits", "rules", "assets.jurisdiction", "queues.consumers.visibility_timeout_ms" require target: "cloudflare". They are not available with target: 'workerd'.`,
    );
  });

  it('treats a field without a value as absent', () => {
    expect(
      deriveWorkerdConfig({
        ...minimal,
        secrets: undefined,
        vars: undefined,
        assets: { binding: 'ASSETS', jurisdiction: undefined, html_handling: undefined },
      }),
    ).toEqual({
      ...minimal,
      main: 'worker/index.js',
      assets: { binding: 'ASSETS', directory: 'assets' },
    });
  });
});

// The dev server warns with the same lists, so the build and the warning cannot disagree.
describe('findUnsupportedWorkerdFields', () => {
  it('lets the config of a built app through', () => {
    expect(findUnsupportedWorkerdFields(built)).toEqual([]);
    expect(findUnsupportedWorkerdFields(minimal)).toEqual([]);
  });

  it('lists the fields that deriveWorkerdConfig refuses, in its order', () => {
    const config = {
      ...minimal,
      d1_databases: [{ binding: 'DB' }],
      account_id: '0123456789abcdef',
      limits: { cpu_ms: 50 },
      rules: [{ type: 'Text', globs: ['**/*.md'] }],
      assets: { binding: 'ASSETS', jurisdiction: 'eu', html_handling: undefined },
      secrets: undefined,
      workflows: [{ binding: 'FLOW', name: 'flow', class_name: 'Flow', schedules: ['0 * * * *'] }],
    };
    const fields = [
      'd1_databases',
      'limits',
      'rules',
      'assets.jurisdiction',
      'workflows.schedules',
    ];
    expect(findUnsupportedWorkerdFields(config)).toEqual(fields);
    expect(() => deriveWorkerdConfig(config)).toThrow(unsupportedWorkerdFieldsMessage(fields));
  });

  it('keeps the default ES module rule only beside no_bundle', () => {
    expect(findUnsupportedWorkerdFields({ ...minimal, rules: built.rules })).toEqual([]);
    expect(
      findUnsupportedWorkerdFields({ ...minimal, no_bundle: undefined, rules: built.rules }),
    ).toEqual(['rules']);
  });

  it('leaves an assets value that is not an object to deriveWorkerdConfig', () => {
    expect(findUnsupportedWorkerdFields({ ...minimal, assets: '../client' })).toEqual([]);
  });

  it('lets the required secrets through, and lists what it cannot convert', () => {
    expect(
      findUnsupportedWorkerdFields({ ...minimal, secrets: { required: ['API_TOKEN'] } }),
    ).toEqual([]);
    expect(
      findUnsupportedWorkerdFields({
        ...minimal,
        secrets: { required: ['API_TOKEN'], optional: ['REGION'] },
        assets: { binding: 'ASSETS', jurisdiction: 'eu' },
      }),
    ).toEqual(['secrets.optional', 'assets.jurisdiction']);
  });
});

describe('workerdServerEnvKeys', () => {
  it('lists the required secrets, then the other server keys, each once', () => {
    expect(
      workerdServerEnvKeys({ secrets: { required: ['API_TOKEN', 'SESSION_KEY'] } }, [
        'LOG_LEVEL',
        'API_TOKEN',
      ]),
    ).toEqual([
      { key: 'API_TOKEN', required: true },
      { key: 'SESSION_KEY', required: true },
      { key: 'LOG_LEVEL', required: false },
    ]);
  });

  it('is empty for a config without secrets and an app without env.ts', () => {
    expect(workerdServerEnvKeys({})).toEqual([]);
    expect(workerdServerEnvKeys({ secrets: undefined }, [])).toEqual([]);
  });
});

describe('workerdServerEnvVariable', () => {
  it.each([
    ['API_TOKEN', 'WORKERD_SECRET_API_TOKEN'],
    ['logLevel', 'WORKERD_SECRET_LOGLEVEL'],
    ['_key2', 'WORKERD_SECRET__KEY2'],
  ])('names the variable that workerd reads for %s', (key, variable) => {
    expect(workerdServerEnvVariable(key)).toBe(variable);
  });
});

describe('findWorkerdServerEnvKeyProblems', () => {
  it('finds nothing in names of letters, digits and underscores that differ beyond case', () => {
    expect(findWorkerdServerEnvKeyProblems([])).toEqual([]);
    expect(
      findWorkerdServerEnvKeyProblems(['API_TOKEN', 'apiToken', 'API_TOKEN_2', '_API', '2FA']),
    ).toEqual([]);
  });

  it('names every problem: each unusable name, then each shared variable', () => {
    expect(findWorkerdServerEnvKeyProblems(['a-b', 'KEY', 'x y', 'key', 'Other', 'OTHER'])).toEqual(
      [
        `env: target: 'workerd' cannot pass the server value "a-b" to the app. workerd reads it from an environment variable, so its name can have only letters, digits and underscores.`,
        `env: target: 'workerd' cannot pass the server value "x y" to the app. workerd reads it from an environment variable, so its name can have only letters, digits and underscores.`,
        `env: target: 'workerd' cannot tell the server values KEY, key apart. workerd reads each of them from the environment variable WORKERD_SECRET_KEY.`,
        `env: target: 'workerd' cannot tell the server values Other, OTHER apart. workerd reads each of them from the environment variable WORKERD_SECRET_OTHER.`,
      ],
    );
  });
});

describe('findWorkerdSharedDataProblems', () => {
  it('finds nothing in bindings that each have a resource of their own', () => {
    expect(findWorkerdSharedDataProblems({})).toEqual([]);
    expect(
      findWorkerdSharedDataProblems({
        kv_namespaces: [
          { binding: 'KV', id: 'local' },
          { binding: 'CACHE', id: 'cache-id' },
        ],
        r2_buckets: [
          { binding: 'STORAGE', bucket_name: 'default' },
          { binding: 'UPLOADS', bucket_name: 'uploads' },
        ],
        workflows: [
          { binding: 'WORKFLOW_GREET', name: 'app_greet', class_name: 'GreetWorkflow' },
          { binding: 'WORKFLOW_IMPORT', name: 'app_import', class_name: 'ImportWorkflow' },
        ],
      }),
    ).toEqual([]);
  });

  it('keeps the kinds of resource apart: a namespace and a bucket can have one identifier', () => {
    expect(
      findWorkerdSharedDataProblems({
        kv_namespaces: [{ binding: 'KV', id: 'app' }],
        r2_buckets: [{ binding: 'STORAGE', bucket_name: 'app' }],
        workflows: [{ binding: 'WORKFLOW_APP', name: 'app', class_name: 'AppWorkflow' }],
      }),
    ).toEqual([]);
  });

  it('names the bindings of each resource that several bindings share', () => {
    expect(
      findWorkerdSharedDataProblems({
        kv_namespaces: [
          { binding: 'KV', id: 'shared' },
          { binding: 'SESSIONS', id: 'sessions' },
          { binding: 'CACHE', id: 'shared' },
          { binding: 'PAGES', id: 'shared' },
        ],
        r2_buckets: [
          { binding: 'STORAGE', bucket_name: 'files' },
          { binding: 'UPLOADS', bucket_name: 'files' },
        ],
        workflows: [
          { binding: 'WORKFLOW_GREET', name: 'greet', class_name: 'GreetWorkflow' },
          { binding: 'WORKFLOW_HELLO', name: 'greet', class_name: 'GreetWorkflow' },
        ],
      }),
    ).toEqual([
      `kv: target: 'workerd' cannot give the bindings "KV", "CACHE", and "PAGES" the one KV namespace that they share ("shared"). workerd keeps the data of each binding under the name of the binding, so each would get data of its own. Use one binding for the KV namespace.`,
      `storage: target: 'workerd' cannot give the bindings "STORAGE" and "UPLOADS" the one R2 bucket that they share ("files"). workerd keeps the data of each binding under the name of the binding, so each would get data of its own. Use one binding for the R2 bucket.`,
      `workflows: target: 'workerd' cannot give the bindings "WORKFLOW_GREET" and "WORKFLOW_HELLO" the one Workflow that they share ("greet"). workerd keeps the data of each binding under the name of the binding, so each would get data of its own. Use one binding for the Workflow.`,
    ]);
  });

  it('counts a binding once that the config lists twice', () => {
    expect(
      findWorkerdSharedDataProblems({
        kv_namespaces: [
          { binding: 'KV', id: 'shared' },
          { binding: 'KV', id: 'shared' },
        ],
      }),
    ).toEqual([]);
  });

  it('finds nothing to share in entries without an identifier, or of another shape', () => {
    expect(
      findWorkerdSharedDataProblems({
        // Void binds each of these to a resource of its own.
        kv_namespaces: [{ binding: 'KV' }, { binding: 'CACHE' }, { id: 'shared' }, 'KV', null],
        r2_buckets: 'files',
        workflows: [
          { binding: 'WORKFLOW_GREET', name: 1 },
          { binding: 2, name: 'greet' },
        ],
      }),
    ).toEqual([]);
  });
});

describe('findWorkerdQueueConsumerProblems', () => {
  it('finds nothing in queues with one consumer each', () => {
    expect(findWorkerdQueueConsumerProblems({})).toEqual([]);
    expect(findWorkerdQueueConsumerProblems({ queues: {} })).toEqual([]);
    expect(
      findWorkerdQueueConsumerProblems({
        queues: {
          // Two producers of one queue are two bindings to it, with which workerd starts.
          producers: [
            { queue: 'jobs', binding: 'QUEUE_JOBS' },
            { queue: 'jobs', binding: 'JOBS' },
          ],
          consumers: [{ queue: 'jobs', max_batch_timeout: 1 }, { queue: 'emails' }],
        },
      }),
    ).toEqual([]);
  });

  it('names each queue with more than one consumer, with which workerd does not start', () => {
    expect(
      findWorkerdQueueConsumerProblems({
        queues: {
          consumers: [
            // What Void writes for queues/jobs.ts, then what the config of the app adds.
            { queue: 'jobs', max_batch_timeout: 1 },
            { queue: 'emails' },
            { queue: 'jobs', dead_letter_queue: 'jobs-dlq' },
            { queue: 'jobs' },
          ],
        },
      }),
    ).toEqual([
      `queues: target: 'workerd' cannot run the queue "jobs" with 3 consumers. workerd does not start with more than one consumer of a queue. A file in queues/ is the consumer of its queue: remove the other consumer of "jobs" from the "cloudflare" settings in void.config.ts.`,
    ]);
  });

  it('leaves a value of another shape to workerd, which refuses it', () => {
    expect(findWorkerdQueueConsumerProblems({ queues: 'jobs' })).toEqual([]);
    expect(findWorkerdQueueConsumerProblems({ queues: { consumers: 'jobs' } })).toEqual([]);
    expect(
      findWorkerdQueueConsumerProblems({ queues: { consumers: ['jobs', 'jobs', { queue: 1 }] } }),
    ).toEqual([]);
  });
});

describe('findWorkerdResourceProblems', () => {
  it('names what several bindings share, then the queues, then the names of Workflows', () => {
    const binding = `WORKFLOW_${'A'.repeat(56)}`;
    const problems = findWorkerdResourceProblems({
      workflows: [{ name: 'app_a', binding, class_name: 'AWorkflow' }],
      queues: { consumers: [{ queue: 'jobs' }, { queue: 'jobs' }] },
      r2_buckets: [
        { binding: 'STORAGE', bucket_name: 'files' },
        { binding: 'UPLOADS', bucket_name: 'files' },
      ],
    });
    expect(problems.map((problem) => problem.slice(0, problem.indexOf(':')))).toEqual([
      'storage',
      'queues',
      'workflows',
    ]);
    expect(findWorkerdResourceProblems({})).toEqual([]);
  });

  it('fails a build with every problem, one on each line', () => {
    expect(() =>
      deriveWorkerdConfig({
        name: 'app',
        main: 'index.js',
        no_bundle: true,
        queues: { consumers: [{ queue: 'jobs' }, { queue: 'jobs', dead_letter_queue: 'dlq' }] },
        kv_namespaces: [
          { binding: 'KV', id: 'shared' },
          { binding: 'CACHE', id: 'shared' },
        ],
      }),
    ).toThrow(
      /^kv: target: 'workerd' cannot give the bindings "KV" and "CACHE" .+\nqueues: target: 'workerd' cannot run the queue "jobs" with 2 consumers\. .+$/,
    );
  });
});

describe('findWorkerdWorkflowNameProblems', () => {
  const workflow = (binding: unknown) => ({ name: 'app_greet', binding, class_name: 'Greet' });

  it('finds nothing in bindings that workerd accepts as the name of a Workflow', () => {
    expect(findWorkerdWorkflowNameProblems({})).toEqual([]);
    expect(findWorkerdWorkflowNameProblems({ workflows: [] })).toEqual([]);
    expect(
      findWorkerdWorkflowNameProblems({
        workflows: [
          workflow('WORKFLOW_GREET'),
          workflow('workflow-greet'),
          workflow('_2'),
          // The longest name that workerd starts with.
          workflow(`WORKFLOW_${'A'.repeat(55)}`),
        ],
      }),
    ).toEqual([]);
  });

  it('names each binding that workerd refuses as a name', () => {
    const tooLong = `WORKFLOW_${'A'.repeat(56)}`;
    const problems = findWorkerdWorkflowNameProblems({
      workflows: [workflow('WORKFLOW_GREET'), workflow(tooLong), workflow('-greet'), workflow('')],
    });
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain(`the Workflow with the binding "${tooLong}"`);
    expect(problems[1]).toContain('the Workflow with the binding "-greet"');
    expect(problems[2]).toContain('the Workflow with the binding ""');
  });

  it('leaves what is not a Workflow with a binding to workerd', () => {
    expect(findWorkerdWorkflowNameProblems({ workflows: 'greet' })).toEqual([]);
    expect(
      findWorkerdWorkflowNameProblems({ workflows: ['greet', workflow(undefined), workflow(1)] }),
    ).toEqual([]);
  });
});

describe('unsupportedWorkerdFieldsMessage', () => {
  it('names one field or several', () => {
    expect(unsupportedWorkerdFieldsMessage(['limits'])).toBe(
      `workerd: the Worker config field "limits" requires target: "cloudflare". It is not available with target: 'workerd'.`,
    );
    expect(unsupportedWorkerdFieldsMessage(['limits', 'assets.jurisdiction'])).toBe(
      `workerd: the Worker config fields "limits", "assets.jurisdiction" require target: "cloudflare". They are not available with target: 'workerd'.`,
    );
  });
});
