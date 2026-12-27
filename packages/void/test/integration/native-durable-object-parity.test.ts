/**
 * A class registered with `defineDurableObject()` answers as it does when Cloudflare constructs it
 * directly. Each class here is exported twice, by the generated entry and as it is, and both get
 * the same calls. The built Worker runs on plain workerd, where nothing else extends the classes.
 */
import { mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { getWorkerConfigPath, getWorkerDir } from '@cloudflare/build-output-utils';
import { Miniflare } from 'miniflare';
import { toSlash } from 'pathslash';
import { afterAll, beforeAll, describe, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import {
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';

const packageRoot = join(import.meta.dirname, '../..');

/** The body of each class, by file name in `durable-objects/`. */
const classes = {
  shelf: `class Shelf extends DurableObject {
  static section = 'fiction';
  #books = ['Emma'];
  field = 'own field';
  arrow = () => this.#books;
  constructor(ctx, env) {
    super(ctx, env);
    this.builtAs = new.target === Shelf;
    this.setInConstructor = () => this.#books;
    this.bound = this.bound.bind(this);
  }
  #count() { return this.#books.length; }
  count() { return this.#count(); }
  bound() { return this.count(); }
  get first() { return this.#books[0]; }
  get reader() { return function () { return this.#books; }; }
  get otherFirst() { return this.env.SHELF.getByName('other').first; }
  add(book) { this.#books.push(book); }
  fail() { throw new RangeError('No such book'); }
  describe() {
    return {
      name: this.constructor.name,
      section: this.constructor.section,
      own: this.constructor === Shelf && this instanceof Shelf,
      builtAs: this.builtAs,
    };
  }
  [Symbol.for('hidden')]() {}
  async fetch(request) { return new Response(request.method + this.count()); }
}`,
  // A constructor may return a Proxy, as tracing libraries do. This one refuses a method.
  guarded: `class Guarded extends DurableObject {
  #books = ['Emma'];
  constructor(ctx, env) {
    super(ctx, env);
    return new Proxy(this, {
      get(target, key) {
        if (key === 'remove') return () => { throw new Error('Denied by the guard'); };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }
  // Tracing libraries return functions whose own bind() and apply() do something else.
  get traced() {
    const own = function () { return this.count(); };
    return Object.assign(own, { bind: () => own, apply: () => 'untraced', call: () => 'untraced' });
  }
  remove() { return 'removed'; }
  count() { return this.#books.length; }
  async fetch() { return new Response('fetched ' + this.count()); }
}`,
  frozen: `class Frozen extends DurableObject {
  alarm = async () => {};
  constructor(ctx, env) {
    super(ctx, env);
    Object.defineProperty(this, 'fetch', { value: async () => new Response('defined') });
    Object.freeze(this);
  }
  count() { return 1; }
}`,
} as const;

/** Every name is read, then called, on both classes. */
const names = {
  shelf:
    'count bound first reader otherFirst add fail describe fetch field arrow builtAs setInConstructor #books ctx env missing constructor constructor.section toString __proto__ hasOwnProperty alarm',
  guarded: 'count remove traced fetch missing',
  frozen: 'count fetch alarm missing',
};

const files = {
  'package.json': '{"name":"parity","type":"module","scripts":{"dev":"vp dev"}}',
  'vite.config.ts':
    "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
  'void.config.ts': `export default {
  worker: { compatibility_date: '2026-02-24' },
  cloudflare: {
    durable_objects: { bindings: ${JSON.stringify(
      Object.keys(classes).map((file) => ({
        name: `PLAIN_${file.toUpperCase()}`,
        class_name: `Plain${file}`,
      })),
    )} },
    migrations: [{ tag: 'plain', new_sqlite_classes: ${JSON.stringify(Object.keys(classes).map((file) => `Plain${file}`))} }],
  },
};`,
  'worker.exports.ts': Object.keys(classes)
    .map(
      (file) =>
        `import ${file} from './durable-objects/${file}.ts';\nexport const Plain${file} = ${file}.class;\n`,
    )
    .join(''),
  ...Object.fromEntries(
    Object.entries(classes).map(([file, source]) => [
      `durable-objects/${file}.ts`,
      `import { DurableObject } from 'cloudflare:workers';
import { defineDurableObject } from 'void/durable';
${source}
export default defineDurableObject({ class: ${/class (\w+)/.exec(source)?.[1]} });
`,
    ]),
  ),
  // Calls that begin work directly in the method, with no other method of the class between.
  'durable-objects/desk.ts': `import { DurableObject } from 'cloudflare:workers';
import { requestLocal, waitUntil } from 'void';
import { defineDurableObject } from 'void/durable';
const visit = requestLocal(() => ({}));
class Desk extends DurableObject {
  #title = 'Emma';
  rename() { waitUntil(this.ctx.storage.put('title', this.#title)); return visit.get() === visit.get() && this.#title; }
  get renamed() { waitUntil(Promise.resolve()); return this.#title; }
  autobound() { waitUntil(Promise.resolve()); return this.#title; }
}
// What an autobind decorator does.
const { autobound } = Desk.prototype;
Object.defineProperty(Desk.prototype, 'autobound', { get() { return autobound.bind(this); } });
export default defineDurableObject({ class: Desk });
`,
  'routes/desk.ts': `import { defineHandler } from 'void';
import desk from '../durable-objects/desk.ts';
export const GET = defineHandler(async (c) => {
  const stub = desk.get('main');
  const name = c.req.query('name');
  try {
    return c.json(await (name === 'renamed' ? stub.renamed : stub[name]()));
  } catch (error) {
    return c.json(error.message);
  }
});
`,
  'routes/compare.ts': `import { env } from 'cloudflare:workers';
import { defineHandler } from 'void';
const show = async (run) => {
  try {
    const value = await run();
    if (value instanceof Response) return 'response ' + (await value.text());
    return typeof value === 'object' || typeof value === 'string' ? value : String(value);
  } catch (error) {
    // Dev can't send an RPC promise that a getter returns, and names the object in its message.
    return error.name === 'DataCloneError' ? error.name : error.name + ': ' + error.message;
  }
};
const names = ${JSON.stringify(names)};
export const GET = defineHandler(async (c) => {
  const { file, prefix } = c.req.query();
  const stub = env[prefix + file.toUpperCase()].getByName('main');
  const answers = {};
  for (const name of names[file].split(' ')) {
    const path = name.split('.');
    const last = path.pop();
    const owner = () => path.reduce((value, key) => value[key], stub);
    // \`fetch\` is the stub's own method, so only calling it reaches the class.
    if (name !== 'fetch') answers[name] = await show(() => owner()[last]);
    answers[name + '()'] = await show(() => owner()[last]('https://shelf.invalid/'));
  }
  return c.json(answers);
});
`,
};

let root: string;

beforeAll(async () => {
  root = await createPackageFixtureDir(packageRoot, 'native-durable-object-parity-');
  await Promise.all(
    Object.entries(files).map(async ([name, source]) => {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), source);
    }),
  );
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
}, 60_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

type RunningApp = { base: string | URL; stop(): Promise<void> };

/** The built Worker on workerd alone, as in production. */
async function startBuilt(): Promise<RunningApp> {
  const config = JSON.parse(await readFile(getWorkerConfigPath(root), 'utf8')) as {
    name: string;
    exports: Record<string, unknown>;
    env: Record<string, { type: string }>;
  };
  const bundle = join(getWorkerDir(root), 'bundle');
  const modules = (await readdir(bundle, { recursive: true })).filter((file) =>
    file.endsWith('.js'),
  );
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name: config.name,
          compatibilityDate: '2026-02-24',
          compatibilityFlags: ['nodejs_als'],
          exports: config.exports,
          env: Object.fromEntries(
            Object.entries(config.env).filter(([, binding]) => binding.type === 'durable-object'),
          ),
          manifest: {
            mainModule: 'index.js',
            modules: Object.fromEntries(
              await Promise.all(
                modules.map(async (file) => [
                  toSlash(file),
                  { type: 'esm', contents: await readFile(join(bundle, file), 'utf8') },
                ]),
              ),
            ),
          },
        },
      },
    ],
  } as never);
  return { base: await runtime.ready, stop: () => runtime.dispose() };
}

async function startDev(): Promise<RunningApp> {
  const server = await startServer((port) => spawnFixtureServer(root, 'dev', port), 30_000);
  return { base: server.base, stop: () => killChild(server.child) };
}

describe.each([
  { mode: 'a built Worker', start: startBuilt },
  { mode: 'dev', start: startDev },
])('a class registered with defineDurableObject() in $mode', ({ mode, start }) => {
  let app: RunningApp;

  beforeAll(async () => {
    app = await start();
  }, 40_000);

  afterAll(async () => {
    await app?.stop();
  });

  async function answers(file: keyof typeof classes, prefix = ''): Promise<unknown> {
    const response = await fetch(new URL(`/compare?file=${file}&prefix=${prefix}`, app.base));
    return response.json();
  }

  it.each(['shelf', 'frozen'] as const)('answers as the plain class does (%s)', async (file) => {
    expect(await answers(file)).toEqual(await answers(file, 'PLAIN_'));
  });

  it('asks the Proxy that a constructor returns', async () => {
    const guarded = await answers('guarded');
    expect(guarded).toMatchObject({
      'count()': '1',
      'traced()': '1',
      'remove()': 'Error: Denied by the guard',
      'fetch()': 'response fetched 1',
    });
    // Dev reads methods from the plain class itself, so there its Proxy isn't asked.
    if (mode !== 'dev') {
      expect(guarded).toEqual(await answers('guarded', 'PLAIN_'));
    }
  });

  it.each(['rename', 'renamed', 'autobound'])('begins a request for %s', async (name) => {
    const response = await fetch(new URL(`/desk?name=${name}`, app.base));
    expect(await response.json()).toBe('Emma');
  });
});
