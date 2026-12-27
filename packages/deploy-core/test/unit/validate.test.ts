import { describe, expect, it } from 'vite-plus/test';
import {
  SUPPORTED_MANIFEST_VERSIONS,
  manifestBindingNames,
  validateManifestShape,
} from '../../src/index.ts';
import type { DeployManifest } from '../../src/index.ts';

const sandboxImage = `registry.cloudflare.com/account/app@sha256:${'a'.repeat(64)}`;

it.each<[unknown, string | null]>([
  [{}, null],
  [{ python: sandboxImage, node: 'cloudflare/debian-trixie' }, null],
  [{ default: sandboxImage }, "can't list an image named default"],
  [{ 'a b': sandboxImage }, 'has the name "a b"'],
  [{ python: 'docker.io/python:3' }, 'sandbox.images.python must be a digest-pinned'],
  [{ python: 1 }, 'sandbox.images.python must be a digest-pinned'],
  [
    { python: sandboxImage.replace('/app', `/${'a'.repeat(400)}`) },
    'registry image of at most 400 characters',
  ],
  [[sandboxImage], 'sandbox.images must be an object'],
])('checks the sandbox images %j', (images, message) => {
  const manifest = {
    version: 20,
    bindings: {},
    sandbox: {
      bindingName: 'SANDBOX',
      className: 'SandboxV1',
      containerName: 'void-sandbox',
      image: sandboxImage,
      images,
    },
  };
  const error = validateManifestShape(manifest);
  // A platform that accepts an older version doesn't know the field.
  expect(validateManifestShape({ ...manifest, version: 19 })).toContain(
    'sandbox.images requires manifest version 20',
  );
  if (message === null) {
    expect(error).toBeNull();
  } else {
    expect(error).toContain(message);
  }
});

describe('manifest version', () => {
  const newer = Math.max(...SUPPORTED_MANIFEST_VERSIONS) + 1;

  it.each(SUPPORTED_MANIFEST_VERSIONS)('accepts version %i', (version) => {
    expect(validateManifestShape({ version, bindings: {} })).toBeNull();
  });
  it('asks for a platform upgrade when the client is ahead of the platform', () => {
    expect(validateManifestShape({ version: newer, bindings: {} })).toBe(
      `This Void platform does not support deploy manifest version ${newer}. Ask its administrator to upgrade the platform runtime with \`void platform upgrade\`.`,
    );
  });
  it('reports a newer version before any field that depends on the version', () => {
    expect(
      validateManifestShape({
        version: newer,
        bindings: { r2: ['STORAGE'], browser: 'BROWSER' },
        storage: { locationHint: 'apac' },
        durableObjects: {
          bindings: [
            { bindingName: 'WORKSPACE', className: 'WorkspaceDurableObject', storage: 'sqlite' },
          ],
        },
      }),
    ).toContain('void platform upgrade');
  });
  it.each([undefined, null, 2, 3.5, '3'])('asks for a void update for version %j', (version) => {
    expect(validateManifestShape({ version, bindings: {} })).toBe(
      'Unsupported deploy manifest version. Please update void.',
    );
  });
});

describe('D1 read replication', () => {
  it.each([undefined, false, true])('accepts readReplication %s', (readReplication) => {
    expect(
      validateManifestShape({
        version: 3,
        bindings: { d1: ['DB'] },
        database: { readReplication },
      }),
    ).toBeNull();
  });
  it.each([null, true, { readReplication: 'true' }, { readReplication: 1 }, { replicas: true }])(
    'rejects invalid database preferences %j',
    (database) => {
      expect(
        validateManifestShape({
          version: 3,
          bindings: { d1: ['DB'] },
          database,
        }),
      ).toContain('database.readReplication');
    },
  );
  it('rejects database preferences without a D1 binding', () => {
    expect(
      validateManifestShape({
        version: 3,
        bindings: { hyperdrive: ['HYPERDRIVE'] },
        database: { readReplication: true },
      }),
    ).toContain('requires a D1 binding');
  });
});

describe('queue concurrency', () => {
  it.each([undefined, 1, 2, 250])('accepts maxConcurrency = %s', (maxConcurrency) => {
    expect(
      validateManifestShape({
        version: 3,
        bindings: {},
        queues: [{ name: 'jobs', bindingName: 'QUEUE_JOBS', maxConcurrency }],
      }),
    ).toBeNull();
  });

  it.each([0, -1, 251, 1.5, Infinity, Number.NaN, '2', null])(
    'rejects invalid maxConcurrency = %s',
    (maxConcurrency) => {
      expect(
        validateManifestShape({
          version: 3,
          bindings: {},
          queues: [{ name: 'jobs', bindingName: 'QUEUE_JOBS', maxConcurrency }],
        }),
      ).toBe(
        'invalid manifest shape: queues entry maxConcurrency must be an integer between 1 and 250',
      );
    },
  );
});

describe('R2 location hints', () => {
  it('accepts custom Durable Objects alongside a location hint', () => {
    expect(
      validateManifestShape({
        version: 5,
        bindings: { r2: ['STORAGE'] },
        storage: { locationHint: 'apac' },
        durableObjects: {
          bindings: [
            { bindingName: 'WORKSPACE', className: 'WorkspaceDurableObject', storage: 'sqlite' },
          ],
        },
      }),
    ).toBeNull();
  });
  it.each(['apac', 'eeur', 'enam', 'weur', 'wnam', 'oc'])(
    'accepts %s in manifest v5',
    (locationHint) => {
      expect(
        validateManifestShape({
          version: 5,
          bindings: { r2: ['STORAGE'] },
          storage: { locationHint },
        }),
      ).toBeNull();
    },
  );
  it.each(['APAC', '', null, {}, true])('rejects invalid hint %j', (locationHint) => {
    expect(
      validateManifestShape({
        version: 5,
        bindings: { r2: ['STORAGE'] },
        storage: { locationHint },
      }),
    ).toContain('locationHint');
  });
  it('requires manifest v5 so older platforms cannot silently ignore the hint', () => {
    expect(
      validateManifestShape({
        version: 3,
        bindings: { r2: ['STORAGE'] },
        storage: { locationHint: 'apac' },
      }),
    ).toContain('version 5');
  });
});

describe('migration execution mode', () => {
  it.each(['apply', 'skip', undefined])('accepts %s', (migrationMode) => {
    expect(validateManifestShape({ version: 3, bindings: {}, migrationMode })).toBeNull();
  });
  it.each([true, null, 'disabled', {}])('rejects %s', (migrationMode) => {
    expect(validateManifestShape({ version: 3, bindings: {}, migrationMode })).toContain(
      'migrationMode must be apply or skip',
    );
  });
});

describe('subdomains', () => {
  it.each([true, false, undefined])('accepts %s', (subdomains) => {
    expect(validateManifestShape({ version: 3, bindings: {}, subdomains })).toBeNull();
  });
  it.each(['true', 1, null, {}])('rejects non-boolean %s', (subdomains) => {
    expect(validateManifestShape({ version: 3, bindings: {}, subdomains })).toContain(
      'subdomains must be a boolean',
    );
  });
});

describe('alwaysUseHttps', () => {
  it.each([true, false, undefined])('accepts %s', (alwaysUseHttps) => {
    expect(validateManifestShape({ version: 3, bindings: {}, alwaysUseHttps })).toBeNull();
  });
  it.each(['true', 1, null, {}])('rejects non-boolean %s', (alwaysUseHttps) => {
    expect(validateManifestShape({ version: 3, bindings: {}, alwaysUseHttps })).toContain(
      'alwaysUseHttps must be a boolean',
    );
  });
});

describe('custom Durable Object declarations', () => {
  const binding = {
    bindingName: 'WORKSPACE',
    className: 'WorkspaceDurableObject',
    storage: 'sqlite',
  };
  const manifest = (bindings: Array<unknown> = [binding]) => ({
    version: 4,
    bindings: {},
    durableObjects: { bindings },
  });
  it('accepts local SQLite classes and leaves ordinary apps on version 3', () => {
    expect(validateManifestShape(manifest())).toBeNull();
    expect(validateManifestShape({ version: 3, bindings: {} })).toBeNull();
    expect(validateManifestShape({ ...manifest(), version: 3 })).toContain('version 4');
  });
  it.each([
    { script_name: 'another-project' },
    { namespace_id: 'foreign' },
    { storage: 'legacy-kv' },
    { bindingName: '__VOID_PROXY' },
    { bindingName: 'ASSETS' },
    { className: 'Invalid-name' },
  ])('rejects unsafe binding fields %j', (fields) => {
    expect(validateManifestShape(manifest([{ ...binding, ...fields }]))).not.toBeNull();
  });
  it('rejects duplicate classes and binding collisions', () => {
    expect(validateManifestShape(manifest([binding, binding]))).toContain('unique');
    expect(validateManifestShape({ ...manifest(), bindings: { r2: ['WORKSPACE'] } })).toContain(
      'unique',
    );
    expect(validateManifestShape({ ...manifest(), vars: { WORKSPACE: 'value' } })).toContain(
      'unique',
    );
  });
});

// Browser Run requires manifest v6: platforms that support only v3–v5 reject
// the deployment instead of uploading a Worker without the binding.
describe('Browser Run binding', () => {
  it('is supported by this platform', () => {
    expect(SUPPORTED_MANIFEST_VERSIONS).toContain(6);
  });
  it.each([3, 4, 5])('requires manifest v6 instead of v%i', (version) => {
    expect(validateManifestShape({ version, bindings: { browser: 'BROWSER' } })).toContain(
      'version 6',
    );
  });
  it('accepts a binding name with R2 location hints and Durable Objects in v6', () => {
    expect(
      validateManifestShape({
        version: 6,
        bindings: { r2: ['STORAGE'], browser: 'BROWSER' },
        storage: { locationHint: 'apac' },
        durableObjects: {
          bindings: [
            { bindingName: 'WORKSPACE', className: 'WorkspaceDurableObject', storage: 'sqlite' },
          ],
        },
      }),
    ).toBeNull();
  });
  it.each([42, '', true, ['BROWSER'], '__VOID_PROXY', 'ASSETS', 'NOT-AN-IDENTIFIER'])(
    'rejects the binding name %j',
    (browser) => {
      expect(validateManifestShape({ version: 6, bindings: { browser } })).toContain(
        'bindings.browser',
      );
    },
  );
  it.each([
    ['a var', { bindings: { browser: 'BROWSER' }, vars: { BROWSER: 'x' } }],
    ['a KV binding', { bindings: { kv: ['BROWSER'], browser: 'BROWSER' } }],
    [
      'a Durable Object',
      {
        bindings: { browser: 'BROWSER' },
        durableObjects: {
          bindings: [{ bindingName: 'BROWSER', className: 'Browser', storage: 'sqlite' }],
        },
      },
    ],
  ])('rejects a binding name also used by %s', (_owner, fields) => {
    expect(validateManifestShape({ version: 6, ...fields })).toContain('unique');
  });
  it.each([
    ['queue', { queues: [null] }, 'queues'],
    ['WebSocket route', { websocket: { routes: [null] } }, 'websocket'],
  ])('reports a malformed %s instead of throwing', (_entry, fields, message) => {
    expect(
      validateManifestShape({ version: 6, bindings: { browser: 'BROWSER' }, ...fields }),
    ).toContain(message);
  });
});

// Images requires manifest v9 so platforms without the proxy entrypoint refuse the app.
describe('Images binding', () => {
  it.each([3, 6, 8])('requires manifest v9 instead of v%i', (version) => {
    expect(validateManifestShape({ version, bindings: { images: 'IMAGES' } })).toContain(
      'version 9',
    );
  });
  it('accepts a binding name beside Browser Run in v9', () => {
    expect(
      validateManifestShape({ version: 9, bindings: { browser: 'BROWSER', images: 'IMAGES' } }),
    ).toBeNull();
  });
  it.each([42, '', '__VOID_PROXY', 'NOT-AN-IDENTIFIER'])(
    'rejects the binding name %j',
    (images) => {
      expect(validateManifestShape({ version: 9, bindings: { images } })).toContain(
        'bindings.images',
      );
    },
  );
  it.each([
    ['a var', { bindings: { images: 'IMAGES' }, vars: { IMAGES: 'x' } }],
    ['the Browser Run binding', { bindings: { browser: 'IMAGES', images: 'IMAGES' } }],
    ['an R2 binding', { bindings: { r2: ['IMAGES'], images: 'IMAGES' } }],
  ])('rejects a binding name also used by %s', (_owner, fields) => {
    expect(validateManifestShape({ version: 9, ...fields })).toContain('unique');
  });
});

// Rate limiters require manifest v13, so platforms that would drop them refuse the app.
describe('Rate limiter bindings', () => {
  const limiter = { name: 'LIMITER', namespace_id: '1001', simple: { limit: 10, period: 60 } };

  it.each([3, 12])('requires manifest v13 instead of v%i', (version) => {
    expect(validateManifestShape({ version, bindings: { rateLimits: [limiter] } })).toContain(
      'version 13',
    );
  });
  it('accepts limiters that share an ID, beside other bindings', () => {
    const rateLimits = [limiter, { ...limiter, name: 'GLOBAL_LIMITER', scope: 'global' }];
    expect(validateManifestShape({ version: 13, bindings: { d1: ['DB'], rateLimits } })).toBeNull();
  });
  it.each([
    ['no limiters', []],
    ['a reserved name', [{ ...limiter, name: '__VOID_PROXY' }]],
    ['a numeric ID', [{ ...limiter, namespace_id: 1001 }]],
    ['a limit of 0', [{ ...limiter, simple: { limit: 0, period: 60 } }]],
    ['another period', [{ ...limiter, simple: { limit: 10, period: 30 } }]],
    ['another scope', [{ ...limiter, scope: 'region' }]],
    ['an unknown option', [{ ...limiter, simple: { ...limiter.simple, mitigation_timeout: 60 } }]],
  ])('rejects %s', (_case, rateLimits) => {
    expect(validateManifestShape({ version: 13, bindings: { rateLimits } })).toContain(
      'bindings.rateLimits must be',
    );
  });
  it.each([
    ['another limiter', { bindings: { rateLimits: [limiter, limiter] } }],
    ['a KV binding', { bindings: { kv: ['LIMITER'], rateLimits: [limiter] } }],
    ['a var', { bindings: { rateLimits: [limiter] }, vars: { LIMITER: 'x' } }],
  ])('rejects a name also used by %s', (_owner, fields) => {
    expect(validateManifestShape({ version: 13, ...fields })).toContain('must be unique');
  });
  it('keeps other bindings from taking a limiter name', () => {
    expect(
      validateManifestShape({
        version: 13,
        bindings: { images: 'LIMITER', rateLimits: [limiter] },
      }),
    ).toContain('bindings.images must be unique');
  });
});

// Both require manifest v14, so platforms that would drop them refuse the app.
describe('Analytics Engine and Media bindings', () => {
  const events = { name: 'EVENTS', dataset: 'events' };

  it.each([
    ['analyticsEngine', { analyticsEngine: [events] }],
    ['media', { media: 'MEDIA' }],
  ])('requires manifest v14 for %s', (_key, bindings) => {
    expect(validateManifestShape({ version: 13, bindings })).toContain('version 14');
    expect(validateManifestShape({ version: 14, bindings })).toBeNull();
  });
  it.each([
    ['no datasets', []],
    ['a reserved name', [{ ...events, name: '__VOID_PROXY' }]],
    ['no dataset name', [{ name: 'EVENTS' }]],
    ['a dataset name with other characters', [{ ...events, dataset: "a'; SELECT" }]],
    ['an unknown option', [{ ...events, account: 'other' }]],
  ])('rejects %s', (_case, analyticsEngine) => {
    expect(validateManifestShape({ version: 14, bindings: { analyticsEngine } })).toContain(
      'bindings.analyticsEngine must be',
    );
  });
  it('keeps their names unique', () => {
    expect(
      validateManifestShape({
        version: 14,
        bindings: { media: 'EVENTS', analyticsEngine: [events] },
      }),
    ).toContain('must be unique');
    expect(
      validateManifestShape({
        version: 14,
        bindings: { kv: ['EVENTS'], analyticsEngine: [events] },
      }),
    ).toContain('must be unique');
  });
});

// Worker Loaders require manifest v15, so platforms that would drop them refuse the app.
describe('Worker Loader bindings', () => {
  it('requires manifest v15', () => {
    const bindings = { workerLoaders: [{ name: 'LOADER' }] };
    expect(validateManifestShape({ version: 14, bindings })).toContain('version 15');
    expect(validateManifestShape({ version: 15, bindings })).toBeNull();
  });
  it.each([[[]], [['LOADER']], [[{ name: '__VOID_PROXY' }]], [[{ name: 'LOADER', id: 'x' }]]])(
    'rejects %j',
    (workerLoaders) => {
      expect(validateManifestShape({ version: 15, bindings: { workerLoaders } })).toContain(
        'bindings.workerLoaders must be',
      );
    },
  );
  it('keeps their names unique', () => {
    const workerLoaders = [{ name: 'LOADER' }];
    expect(
      validateManifestShape({ version: 15, bindings: { r2: ['LOADER'], workerLoaders } }),
    ).toContain('must be unique');
  });
});

// Vectorize indexes require manifest v17, so platforms that wouldn't create them refuse the app.
describe('Vectorize bindings', () => {
  const products = { name: 'PRODUCTS', indexName: 'products', dimensions: 768, metric: 'cosine' };

  it('requires manifest v17', () => {
    const bindings = {
      vectorize: [{ ...products, metadataIndexes: { category: 'string', price: 'number' } }],
    };
    expect(validateManifestShape({ version: 16, bindings })).toContain('version 17');
    expect(validateManifestShape({ version: 17, bindings })).toBeNull();
  });
  it.each([
    ['no indexes', []],
    ['a reserved name', [{ ...products, name: '__VOID_PROXY' }]],
    ['the name of an app-to-app call', [{ ...products, name: '__VOID_APP_INBOX' }]],
    // With the project's ID in front, Cloudflare's 64 characters leave 46.
    ['an index name that is too long', [{ ...products, indexName: 'a'.repeat(47) }]],
    ['an index name with capitals', [{ ...products, indexName: 'Products' }]],
    ['an index name that ends in a hyphen', [{ ...products, indexName: 'products-' }]],
    ['an index name of one letter', [{ ...products, indexName: 'p' }]],
    ['no index name beside a valid entry', [products, { ...products, indexName: undefined }]],
    ['too few dimensions', [{ ...products, dimensions: 31 }]],
    ['too many dimensions', [{ ...products, dimensions: 1537 }]],
    ['another metric', [{ ...products, metric: 'manhattan' }]],
    ['another metadata type', [{ ...products, metadataIndexes: { at: 'date' } }]],
    ['a metadata property with a quote', [{ ...products, metadataIndexes: { 'a"b': 'string' } }]],
    [
      'a metadata property that starts with $',
      [{ ...products, metadataIndexes: { $a: 'string' } }],
    ],
    ['an unnamed metadata property', [{ ...products, metadataIndexes: { '': 'string' } }]],
    ['an unknown option', [{ ...products, preset: 'x' }]],
  ])('rejects %s', (_case, vectorize) => {
    expect(validateManifestShape({ version: 17, bindings: { vectorize } })).toContain(
      'bindings.vectorize must be',
    );
  });
  it.each([
    { dimensions: 384 },
    { metric: 'euclidean' },
    { metadataIndexes: { category: 'number' } },
    { metadataIndexes: undefined },
  ])('rejects conflicting settings for an alias of the same index: %j', (settings) => {
    const first = { ...products, metadataIndexes: { category: 'string' } };
    const vectorize = [first, { ...first, name: 'AGAIN', ...settings }];
    expect(validateManifestShape({ version: 17, bindings: { vectorize } })).toContain(
      'different settings for index "products"',
    );
  });
  it('ignores the order of metadata properties when comparing aliases', () => {
    const vectorize = [
      { ...products, metadataIndexes: { category: 'string', price: 'number' } },
      { ...products, name: 'AGAIN', metadataIndexes: { price: 'number', category: 'string' } },
    ];
    expect(validateManifestShape({ version: 17, bindings: { vectorize } })).toBeNull();
  });
  it('binds an index under several names', () => {
    const bind = (other: object) =>
      validateManifestShape({
        version: 17,
        bindings: { vectorize: [products, { ...products, ...other }] },
      });
    expect(bind({ name: 'AGAIN' })).toBeNull();
    expect(bind({ name: 'AGAIN', metadataIndexes: {} })).toBeNull();
    expect(bind({ indexName: 'other' })).toContain('names must be unique');
    expect(bind({ name: 'OTHER', indexName: 'a'.repeat(46), dimensions: 384 })).toBeNull();
  });
});

// A pipeline requires manifest v18, so platforms that wouldn't create one refuse the app.
describe('Basin Pipelines binding', () => {
  it('requires manifest v18 and a bucket for its files', () => {
    const bindings = { r2: ['STORAGE'], pipeline: 'EVENTS' };
    expect(validateManifestShape({ version: 17, bindings })).toContain('version 18');
    expect(validateManifestShape({ version: 18, bindings })).toBeNull();
    expect(validateManifestShape({ version: 18, bindings: { pipeline: 'EVENTS' } })).toContain(
      'requires an R2 binding',
    );
    expect(
      validateManifestShape({ version: 18, bindings: { r2: ['EVENTS'], pipeline: 'EVENTS' } }),
    ).toContain('must be unique');
    // App-to-app calls bind names like this one.
    expect(
      validateManifestShape({
        version: 18,
        bindings: { r2: ['STORAGE'], pipeline: '__VOID_APP_INBOX' },
      }),
    ).toContain('bindings.pipeline must be');
  });
});

// Every binding's name has to be known to the others, or a second one could silently replace it.
describe('Names shared by bindings', () => {
  it.each([
    ['AI Search', { aiSearch: 'TAKEN' }],
    ['Analytics Engine', { analyticsEngine: [{ name: 'TAKEN', dataset: 'events' }] }],
    ['Media', { media: 'TAKEN' }],
    ['Dynamic Workers', { workerLoaders: [{ name: 'TAKEN' }] }],
    [
      'Vectorize',
      { vectorize: [{ name: 'TAKEN', indexName: 'products', dimensions: 768, metric: 'cosine' }] },
    ],
    ['Basin Pipelines', { r2: ['STORAGE'], pipeline: 'TAKEN' }],
  ])('keeps other bindings from taking the name of %s', (_kind, bindings) => {
    expect(
      validateManifestShape({
        version: Math.max(...SUPPORTED_MANIFEST_VERSIONS),
        bindings: { ...bindings, images: 'TAKEN' },
      }),
    ).toContain('bindings.images must be unique');
  });
});

// An AI Search binding requires manifest v12, so platforms that would drop it refuse the app.
describe('AI Search binding', () => {
  it.each([3, 11])('requires manifest v12 instead of v%i', (version) => {
    expect(validateManifestShape({ version, bindings: { aiSearch: 'SEARCH' } })).toContain(
      'version 12',
    );
  });
  it('accepts one binding name beside other bindings', () => {
    expect(
      validateManifestShape({ version: 12, bindings: { d1: ['DB'], aiSearch: 'SEARCH' } }),
    ).toBeNull();
  });
  it.each([[['SEARCH']], ['__VOID_PROXY'], [{ binding: 'SEARCH', namespace: 'other' }]])(
    'rejects %j',
    (aiSearch) => {
      expect(validateManifestShape({ version: 12, bindings: { aiSearch } })).toContain(
        'bindings.aiSearch must be a valid binding name',
      );
    },
  );
  it.each([
    ['a KV binding', { bindings: { kv: ['SEARCH'], aiSearch: 'SEARCH' } }, 'unique'],
    ['the feature flags binding', { bindings: { flagship: true, aiSearch: 'FLAGS' } }, 'reserved'],
    [
      'a Workflow',
      {
        bindings: { aiSearch: 'WORKFLOW_ORDERS' },
        workflows: [{ bindingName: 'WORKFLOW_ORDERS', className: 'Orders' }],
      },
      'unique local Workflow bindings',
    ],
  ])('rejects a name also used by %s', (_owner, fields, reason) => {
    expect(validateManifestShape({ version: 12, type: 'void', ...fields })).toContain(reason);
  });
});

// Artifacts requires manifest v11 so platforms that predate per-project namespaces refuse the app.
describe('Artifacts bindings', () => {
  it.each([3, 9, 10])('requires manifest v11 instead of v%i', (version) => {
    expect(validateManifestShape({ version, bindings: { artifacts: ['ARTIFACTS'] } })).toContain(
      'version 11',
    );
  });
  it('accepts several binding names beside other bindings in v11', () => {
    expect(
      validateManifestShape({
        version: 11,
        bindings: { d1: ['DB'], images: 'IMAGES', artifacts: ['ARTIFACTS', 'TEMPLATES'] },
      }),
    ).toBeNull();
  });
  it.each([[[]], ['ARTIFACTS'], [[42]], [['__VOID_PROXY']], [['NOT-AN-IDENTIFIER']]])(
    'rejects the binding names %j',
    (artifacts) => {
      expect(validateManifestShape({ version: 11, bindings: { artifacts } })).toContain(
        'bindings.artifacts',
      );
    },
  );
  it.each([
    ['$REPOS', 'must start with a letter'],
    ['REPOS_', 'not end with "_"'],
    ['R'.repeat(46), 'at most 45 characters'],
  ])('rejects %j, whose platform namespace Cloudflare would refuse', (name, reason) => {
    expect(validateManifestShape({ version: 11, bindings: { artifacts: [name] } })).toContain(
      reason,
    );
  });
  it('accepts the longest name whose namespace still fits', () => {
    expect(
      validateManifestShape({ version: 11, bindings: { artifacts: ['R'.repeat(45), 'R'] } }),
    ).toBeNull();
  });
  it('rejects names that would share a namespace because they differ only in case', () => {
    expect(
      validateManifestShape({ version: 11, bindings: { artifacts: ['REPOS', 'repos'] } }),
    ).toContain('differ by more than case');
  });
  it.each([
    ['itself', { bindings: { artifacts: ['ARTIFACTS', 'ARTIFACTS'] } }],
    ['a var', { bindings: { artifacts: ['ARTIFACTS'] }, vars: { ARTIFACTS: 'x' } }],
    ['a KV binding', { bindings: { kv: ['ARTIFACTS'], artifacts: ['ARTIFACTS'] } }],
    ['the Images binding', { bindings: { images: 'ARTIFACTS', artifacts: ['ARTIFACTS'] } }],
    [
      'a Durable Object',
      {
        bindings: { artifacts: ['ARTIFACTS'] },
        durableObjects: {
          bindings: [{ bindingName: 'ARTIFACTS', className: 'Repo', storage: 'sqlite' }],
        },
      },
    ],
  ])('rejects a binding name also used by %s', (_owner, fields) => {
    expect(validateManifestShape({ version: 11, ...fields })).toContain('unique');
  });
});

describe('feature flags', () => {
  // An app that adds Images moves to v9 and must keep its flags.
  it('validates flags in v9 as in v8', () => {
    expect(
      validateManifestShape({ version: 9, bindings: { flagship: true, images: 'IMAGES' } }),
    ).toBeNull();
    expect(validateManifestShape({ version: 9, bindings: { flagship: false } })).toContain(
      'bindings.flagship must be true',
    );
    expect(
      validateManifestShape({ version: 9, bindings: { flagship: true }, type: 'spa' }),
    ).toContain('feature flags require a Worker deployment');
  });
});

function manifestWithMigration(migration: unknown): DeployManifest {
  return {
    version: 3,
    bindings: {},
    websocket: {
      routes: [],
      classes: ['Room'],
      migrations: [migration] as NonNullable<
        NonNullable<DeployManifest['websocket']>['migrations']
      >,
    },
  };
}

describe('manifestBindingNames', () => {
  const rooms = {
    websocket: {
      routes: [{ className: 'ChatWs', bindingName: 'CHAT' }, { className: 'LobbyWs' }],
      classes: ['ChatWs', 'LobbyWs', 'UnroutedWs'],
    },
    live: { bindingName: 'VOID_LIVE', className: 'Live', storage: 'sqlite', classes: ['Live'] },
  };
  const roomNames = ['CHAT', 'LobbyWs', 'VOID_LIVE', 'UnroutedWs'];

  it('reads rooms and live from a manifest that lists them only on their own', () => {
    expect([...manifestBindingNames({ version: 3, bindings: {}, ...rooms })].sort()).toEqual(
      [...roomNames].sort(),
    );
  });

  it('reads every kind of binding from a manifest that also lists them as Durable Objects', () => {
    const manifest = {
      version: 13,
      type: 'void',
      bindings: {
        d1: ['DB'],
        ai: true,
        workersAi: 'MODELS',
        aiSearch: 'SEARCH',
        flagship: true,
        rateLimits: [{ name: 'LIMITER', namespace_id: '1', simple: { limit: 1, period: 10 } }],
      },
      queues: [{ name: 'mail', bindingName: 'QUEUE_MAIL' }],
      workflows: [{ bindingName: 'WORKFLOW_SYNC', className: 'Sync' }],
      durableObjects: {
        bindings: [
          { bindingName: 'COUNTER', className: 'Counter', storage: 'sqlite' },
          { bindingName: 'CHAT', className: 'ChatWs', storage: 'sqlite' },
        ],
      },
      vars: { PLAIN: 'value' },
      // Not binding names: the platform binds these apps under names of its own.
      apps: { billing: { project: 'billing-app' } },
      callers: { portal: { project: 'portal-app' } },
      ...rooms,
    };
    expect([...manifestBindingNames(manifest)].sort()).toEqual(
      [
        ...roomNames,
        'DB',
        'MODELS',
        'SEARCH',
        'FLAGS',
        'LIMITER',
        'QUEUE_MAIL',
        'WORKFLOW_SYNC',
        'COUNTER',
      ].sort(),
    );
  });

  it('skips malformed fields', () => {
    for (const manifest of [null, {}, { bindings: 1, queues: {}, websocket: [], live: 'x' }]) {
      expect(manifestBindingNames(manifest)).toEqual(new Set());
    }
  });
});

describe('WebSocket deployment manifest validation', () => {
  // The platform writes a class name into the script that hosts the class.
  it.each(['Chat-Room', 'Chat} from "x"; export {y', '1Room', ''])(
    'rejects %j as a room or live class name',
    (className) => {
      const route = {
        version: 3,
        bindings: {},
        websocket: { routes: [{ className }], classes: [] },
      };
      const unrouted = { ...route, websocket: { routes: [], classes: [className] } };
      const live = {
        version: 3,
        bindings: {},
        live: { bindingName: 'VOID_LIVE', className, storage: 'sqlite', classes: [] },
      };
      for (const manifest of [route, unrouted, live]) {
        expect(validateManifestShape(manifest)).toMatch(/class name|non-empty string/);
      }
    },
  );

  it('accepts legacy and SQLite Durable Object migration history', () => {
    expect(
      validateManifestShape(manifestWithMigration({ tag: 'ws-v1', newClasses: ['LegacyRoom'] })),
    ).toBeNull();
    expect(
      validateManifestShape(
        manifestWithMigration({
          tag: 'ws-v2',
          newSqliteClasses: ['Room'],
          deletedClasses: ['RetiredRoom'],
        }),
      ),
    ).toBeNull();
  });

  it('rejects malformed migration tags and class lists', () => {
    expect(validateManifestShape(manifestWithMigration({ tag: '' }))).toContain(
      'non-empty string tag',
    );
    expect(
      validateManifestShape(manifestWithMigration({ tag: 'ws-v1', newSqliteClasses: 'Room' })),
    ).toContain('newSqliteClasses must be an array of strings');
    expect(
      validateManifestShape(manifestWithMigration({ tag: 'ws-v1', deletedClasses: [1] })),
    ).toContain('deletedClasses must be an array of strings');
  });
});

describe('managed email protocol', () => {
  it('accepts version 1 and rejects unknown versions before deployment', () => {
    expect(validateManifestShape({ version: 3, bindings: {}, emailProtocolVersion: 1 })).toBeNull();
    for (const emailProtocolVersion of [0, 2, '1', null, {}]) {
      expect(validateManifestShape({ version: 3, bindings: {}, emailProtocolVersion })).toContain(
        'emailProtocolVersion must be 1',
      );
    }
  });
});

describe('cron expression cap', () => {
  const distinctCron = (i: number) => `${i % 60} ${Math.floor(i / 60)} * * *`;
  const withCrons = (crons: Array<string>) => ({
    version: 3,
    bindings: {},
    schedules: crons.map((cron, i) => ({ name: `job${i}`, cron })),
  });

  it('accepts 100 distinct expressions', () => {
    expect(
      validateManifestShape(withCrons(Array.from({ length: 100 }, (_, i) => distinctCron(i)))),
    ).toBeNull();
  });

  it('counts a shared expression once', () => {
    expect(
      validateManifestShape(withCrons(Array.from({ length: 500 }, (_, i) => distinctCron(i % 10)))),
    ).toBeNull();
  });

  it('rejects 101 distinct expressions', () => {
    const result = validateManifestShape(
      withCrons(Array.from({ length: 101 }, (_, i) => distinctCron(i))),
    );
    expect(result).toContain('101 distinct cron expressions');
    expect(result).toContain('100 per-project limit');
  });

  it('counts different spellings separately', () => {
    const crons = [
      ...Array.from({ length: 99 }, (_, i) => distinctCron(i)),
      '* * * * *',
      '*  * * * *',
    ];
    expect(validateManifestShape(withCrons(crons))).toContain('101 distinct');
  });

  it('accepts 1000 entries sharing one expression', () => {
    expect(
      validateManifestShape(withCrons(Array.from({ length: 1000 }, () => '* * * * *'))),
    ).toBeNull();
  });

  it('rejects 1001 entries sharing one expression', () => {
    const result = validateManifestShape(
      withCrons(Array.from({ length: 1001 }, () => '* * * * *')),
    );
    expect(result).toContain('1001 entries');
    expect(result).toContain('1000 per-project limit');
  });
});

describe('managed Workflows', () => {
  const workflow = { bindingName: 'WORKFLOW_JOB', className: 'JobWorkflow' };
  const manifest = { version: 7, type: 'void', bindings: {}, workflows: [workflow] };
  it('accepts local definitions with the Workflow manifest version', () => {
    expect(validateManifestShape(manifest)).toBeNull();
  });
  it.each([
    { ...manifest, version: 6 },
    { ...manifest, type: 'static' },
    { ...manifest, workflows: [workflow, workflow] },
    { ...manifest, workflows: [{ ...workflow, script_name: 'another-project' }] },
    { ...manifest, vars: { WORKFLOW_JOB: 'conflict' } },
    { ...manifest, durableObjects: { bindings: [{ ...workflow, storage: 'sqlite' }] } },
  ])('rejects unsupported or ambiguous Workflow manifests', (input) => {
    expect(validateManifestShape(input)).toContain('workflow');
  });
});

describe('worker readiness capability', () => {
  it('accepts a v3 manifest with or without the capability', () => {
    expect(validateManifestShape({ version: 3, bindings: {}, workerReadiness: true })).toBeNull();
    expect(validateManifestShape({ version: 3, bindings: {} })).toBeNull();
  });
  it('rejects malformed declarations', () => {
    expect(validateManifestShape({ version: 3, bindings: {}, workerReadiness: 'true' })).toContain(
      'workerReadiness',
    );
  });
});

describe('app-to-app calls', () => {
  it('accepts apps and callers on version 16', () => {
    expect(
      validateManifestShape({
        version: 16,
        bindings: {},
        apps: { inbox: { project: 'inbox-prod' } },
        callers: { dashboard: { project: 'dashboard-prod' } },
        appCallRoutes: [
          { pattern: '/api/items/secret', methods: ['GET'], apps: [] },
          { pattern: '/api/items/:id', methods: ['GET', 'POST'], apps: ['dashboard'] },
          { pattern: '/files/:path{.+}', apps: ['dashboard'] },
        ],
      }),
    ).toBeNull();
  });

  it('needs version 16, so an older platform refuses the deploy instead of dropping the calls', () => {
    expect(
      validateManifestShape({ version: 15, bindings: {}, apps: { inbox: { project: 'inbox' } } }),
    ).toContain('apps requires manifest version 16');
    expect(
      validateManifestShape({
        version: 15,
        bindings: {},
        callers: { dashboard: { project: 'dashboard' } },
      }),
    ).toContain('callers requires manifest version 16');
    const sockets = {
      bindings: {},
      callers: { 'front-door': { project: 'front-door' } },
      appCallSocketRoutes: [{ pattern: '/computers/:computer', apps: ['front-door'] }],
    };
    expect(validateManifestShape({ version: 16, ...sockets })).toContain(
      'appCallSocketRoutes requires manifest version 19',
    );
    expect(validateManifestShape({ version: 19, ...sockets })).toBeNull();
    expect(
      validateManifestShape({
        version: 19,
        ...sockets,
        appCallSocketRoutes: [{ pattern: '/computers/:computer', apps: ['someone'] }],
      }),
    ).toContain('appCallSocketRoutes entries');
    expect(validateManifestShape({ version: 15, bindings: {}, appCallRoutes: [] })).toContain(
      'appCallRoutes requires manifest version 16',
    );
  });

  it.each<[Record<string, unknown>, string]>([
    [{ apps: { '1inbox': { project: 'inbox' } } }, 'apps name "1inbox"'],
    [{ apps: { inbox: { project: 'Inbox Prod' } } }, 'apps.inbox.project'],
    [{ apps: { inbox: { project: 'inbox', routes: [] } } }, 'apps.inbox.project'],
    [{ apps: { 'feed-app': { project: 'a' }, feed_app: { project: 'b' } } }, 'differ by more'],
    [{ callers: { dashboard: { project: 'dashboard', routes: [] } } }, 'callers.dashboard.project'],
    [{ appCallRoutes: [] }, 'appCallRoutes requires callers'],
    ...[
      { pattern: 'api', apps: [] },
      { pattern: '/api', apps: ['stranger'] },
      { pattern: '/api', methods: ['HEAD'], apps: [] },
      { pattern: '/api' },
    ].map((route): [Record<string, unknown>, string] => [
      { callers: { dashboard: { project: 'dashboard' } }, appCallRoutes: [route] },
      'appCallRoutes entries',
    ]),
  ])('rejects %j', (fields, message) => {
    expect(validateManifestShape({ version: 16, bindings: {}, ...fields })).toContain(message);
  });
});
