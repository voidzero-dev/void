import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { toSlash } from 'pathslash';
import { API, SignatureKind, SymbolFlags, TypeFlags } from 'typescript/sync';
import type { Checker, Type } from 'typescript/sync';
import { expect, it } from 'vite-plus/test';
import { spawnAsync } from '../../../../test/child-process.ts';
import { generateRouteTypes } from '../../src/codegen/route-types.ts';
import { loadVoidConfig } from '../../src/config-loader.ts';
import { readConfig } from '../../src/config.ts';

// Apps that turn on `exactOptionalPropertyTypes` can pass `undefined` to an optional field only
// when the field is typed `field?: T | undefined`. These tests compile the built packages.

const packagesDir = join(import.meta.dirname, '..', '..', '..');
// The packages apps import. The deploy and platform packages are contracts between Void's own
// tools, but their types are still checked where these packages expose them.
const appPackages = ['void', 'react', 'vue', 'svelte', 'solid', 'md', 'isr', 'edge'];

// Results Void hands to apps that Void's helpers also take back, such as the navigation state a
// Link reads. Their fields stay `field?: T`, so `'page' in navigation` narrows away `undefined`.
// They are walked as results wherever they appear, so the options their methods take are inputs.
const returnedResults = new Set(['NavigationState', 'VoidRouter']);

const compilerOptions = {
  target: 'ES2022',
  module: 'NodeNext',
  moduleResolution: 'NodeNext',
  lib: ['ES2022', 'DOM', 'DOM.Iterable'],
  types: [],
  strict: true,
  exactOptionalPropertyTypes: true,
  noEmit: true,
  skipLibCheck: true,
};

it.each([true, false])(
  'compiles an app using optional options with exactOptionalPropertyTypes: %s',
  async (exactOptionalPropertyTypes) => {
    const root = await mkdtemp(join(tmpdir(), 'void-exact-optional-'));
    const voidDist = join(packagesDir, 'void', 'dist');
    const { dts } = generateRouteTypes(
      {
        routes: [
          {
            pattern: '/api/items',
            methods: ['GET'],
            params: [],
            catchAll: false,
            env: null,
            filePath: 'api/items.ts',
          },
        ],
        middleware: [],
        jobs: [],
        queues: [],
        pages: { pages: [], layouts: [], namedLayouts: [] },
      },
      join(root, 'routes'),
      join(root, '.void'),
    );
    const files = {
      'package.json': JSON.stringify({ type: 'module' }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          ...compilerOptions,
          exactOptionalPropertyTypes,
          allowImportingTsExtensions: true,
          paths: {
            void: [join(voidDist, 'index.d.mts')],
            'void/auth/cloudflare-access': [join(voidDist, 'runtime/auth/cloudflare-access.d.mts')],
            'void/client': [join(voidDist, 'runtime/client/index.d.mts')],
            'void/pages-client': [join(voidDist, 'pages/client.d.mts')],
            'void/routes': [join(root, '.void/routes.d.ts')],
          },
        },
        files: ['.void/routes.d.ts', 'check.ts'],
      }),
      '.void/routes.d.ts': dts,
      'routes/api/items.ts': `
import { defineHandler } from 'void';
export const GET = defineHandler(() => ({ items: [] as Array<string> }));
`,
      'check.ts': `
import { cloudflareAccess } from 'void/auth/cloudflare-access';
import { fetch } from 'void/client';
import { createVoidRouter } from 'void/pages-client';
import { routeUrl } from 'void/routes';
import type { ActionFormOptions } from 'void/routes';
import type {
  NavigationState,
  RouterPage,
  VoidRouter,
  VoidRouterConfig,
} from 'void/pages-client';

declare const name: string | undefined;
declare const signal: AbortSignal | undefined;
declare const preserveScroll: boolean | undefined;
declare const hash: string | undefined;
declare const router: VoidRouter;
declare const config: VoidRouterConfig;
declare const navigation: NavigationState;

cloudflareAccess({
  teamDomain: 'example.cloudflareaccess.com',
  audience: 'aud',
  devUser: { email: 'dev@example.com', name },
});
await fetch('/api/items', { signal });
await router.visit('/next', { preserveScroll, replace: undefined });
// The route types void prepare generates take undefined too.
routeUrl('/api/items', { hash, query: undefined, params: undefined });
const formOptions: ActionFormOptions<'/notes?create'> = {
  resetOnSuccess: preserveScroll,
  throwOnError: undefined,
  params: undefined,
};

// Callbacks that take a narrower argument than Void declares keep compiling.
declare function showStatus(navigation: NavigationState & { page: RouterPage | null }): void;
declare function trackPath(url: \`/\${string}\`): void;
declare function showTitle(props: { title: string }): void;
createVoidRouter({
  ...config,
  adapter: { ...config.adapter, onDeferredUpdate: showTitle },
  onNavigationChange: showStatus,
  onRouteChange: trackPath,
});
${
  exactOptionalPropertyTypes
    ? `
// Results Void hands out keep their optional fields free of undefined.
if ('page' in navigation) {
  const page: RouterPage | null = navigation.page;
}
`
    : ''
}`,
    };

    try {
      await Promise.all(
        Object.entries(files).map(async ([path, content]) => {
          await mkdir(dirname(join(root, path)), { recursive: true });
          await writeFile(join(root, path), content);
        }),
      );
      const tsrs = join(
        dirname(createRequire(import.meta.url).resolve('tsrs/package.json')),
        'bin/tsrs',
      );
      const result = await spawnAsync(process.execPath, [tsrs, '-p', join(root, 'tsconfig.json')], {
        encoding: 'utf8',
        timeout: 30_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status, result.stdout + result.stderr).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('types every optional field of a public input to accept undefined', async () => {
  const entryFiles: Array<{ label: string; file: string }> = [];
  // Read concurrently, then walk in package order: the walk records each type the first time.
  const manifests = await Promise.all(
    appPackages.map(
      async (dir) =>
        JSON.parse(await readFile(join(packagesDir, dir, 'package.json'), 'utf8')) as {
          name: string;
          exports: Record<string, string | { types?: string }>;
        },
    ),
  );
  for (const [index, dir] of appPackages.entries()) {
    const manifest = manifests[index];
    for (const [subpath, target] of Object.entries(manifest.exports)) {
      // Underscored subpaths are Void's internal plumbing.
      const types = typeof target === 'object' ? target.types : undefined;
      if (subpath.startsWith('./_') || !types || !/\.d\.m?ts$/.test(types)) {
        continue;
      }
      entryFiles.push({
        label: manifest.name + subpath.slice(1),
        file: join(packagesDir, dir, types),
      });
    }
  }
  const walk = await walkPublicInputs(entryFiles);
  // Over 700 when written. A walk that stops reaching the options would pass vacuously.
  expect(walk.optionalFields.length).toBeGreaterThan(500);
  expect(walk.rejectingUndefined.sort()).toEqual([]);
});

it('loads void.config.ts with any optional field set to undefined as if it were left out', async () => {
  const walk = await walkPublicInputs([
    { label: 'void/config', file: join(packagesDir, 'void', 'dist', 'config-entry.d.mts') },
  ]);
  // Each field as its steps: a property name, `[]` for an array element or `{}` for a record
  // value, such as `cloudflare`, `d1_databases`, `[]`, `database_id`.
  const fields = walk.optionalFields.flatMap((path) => {
    const chain = /^void\/config#defineConfig\(config\)((?:\.[A-Za-z_$][\w$]*|\[\]|\{\})+)$/.exec(
      path,
    )?.[1];
    return chain
      ? [[...chain.matchAll(/\.([A-Za-z_$][\w$]*)|\[\]|\{\}/g)].map((step) => step[1] ?? step[0])]
      : [];
  });
  // Over 100 when written, about 25 of them inside an array element or a record value.
  expect(fields.length).toBeGreaterThan(80);
  expect(fields.filter((field) => field.includes('[]')).length).toBeGreaterThan(10);
  const root = await mkdtemp(join(tmpdir(), 'void-exact-optional-config-'));
  try {
    const mismatched: Array<string> = [];
    // One config file, rewritten and loaded for each field in turn.
    for (const field of fields) {
      const { source, omitted } = configSettingUndefined(field);
      await writeFile(join(root, 'void.config.ts'), `export default ${source};\n`);
      try {
        // `toStrictEqual` tells a key set to `undefined` apart from a missing one.
        expect(loadVoidConfig(root, { fsCache: false })?.value).toStrictEqual(omitted);
        // A field inside an array element or record value may need required siblings to validate.
        if (!field.includes('[]') && !field.includes('{}')) {
          readConfig(root, { fsCache: false });
        }
      } catch (error) {
        mismatched.push(`${field.join('.')}: ${(error as Error).message.split('\n')[0]}`);
      }
    }
    expect(mismatched).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('runs void prepare with every inference binding set to undefined', async () => {
  const root = await mkdtemp(join(tmpdir(), 'void-exact-optional-prepare-'));
  try {
    const bindings = ['db', 'kv', 'storage', 'ai', 'email', 'browser'];
    await writeFile(
      join(root, 'void.config.ts'),
      `export default { inference: { bindings: { ${bindings.map((name) => `${name}: undefined`).join(', ')} } } };\n`,
    );
    const result = await spawnAsync(
      process.execPath,
      [join(packagesDir, 'void', 'dist', 'cli', 'cli.mjs'), 'prepare'],
      {
        cwd: root,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root },
      },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/**
 * A config that sets `field` to `undefined`, as source, and the same config without the key, such
 * as `{ "csp": { "reportOnly": undefined } }` and `{ csp: {} }`.
 */
function configSettingUndefined(field: Array<string>): { source: string; omitted: unknown } {
  let source = 'undefined';
  let omitted: unknown = {};
  for (let index = field.length - 1; index >= 0; index--) {
    const step = field[index];
    if (step === '[]') {
      source = `[${source}]`;
      omitted = [omitted];
      continue;
    }
    const key = step === '{}' ? 'example' : step;
    source = `{ ${JSON.stringify(key)}: ${source} }`;
    omitted = index === field.length - 1 ? {} : { [key]: omitted };
  }
  return { source, omitted };
}

/** Walks the exported values of `entryFiles`, as an app compiled against the built packages sees them. */
async function walkPublicInputs(
  entryFiles: Array<{ label: string; file: string }>,
): Promise<PublicInputWalk> {
  const root = await mkdtemp(join(tmpdir(), 'void-exact-optional-inputs-'));
  await writeFile(
    join(root, 'tsconfig.json'),
    JSON.stringify({ compilerOptions, files: entryFiles.map((entry) => entry.file) }),
  );
  const api = new API({ cwd: root });
  try {
    const project = api
      .createSnapshot({ openProjects: [join(root, 'tsconfig.json')] })
      .getProjects()[0];
    if (!project) {
      throw new Error('The TypeScript API opened no project.');
    }
    const walk = new PublicInputWalk(project.checker);
    for (const entry of entryFiles) {
      const sourceFile = project.program.getSourceFile(entry.file);
      const moduleSymbol = sourceFile && project.checker.getSymbolAtLocation(sourceFile);
      if (!moduleSymbol) {
        throw new Error(`No module for ${entry.label}.`);
      }
      for (const exported of project.checker.getExportsOfModule(moduleSymbol)) {
        const target =
          exported.flags & SymbolFlags.Alias
            ? project.checker.getAliasedSymbol(exported)
            : exported;
        // Exported values are what apps call. Exported types say nothing about direction:
        // most describe results, and the ones apps pass in are reached from the values.
        if (target.flags & SymbolFlags.Value) {
          walk.visitExport(
            project.checker.getTypeOfSymbol(target),
            `${entry.label}#${exported.name}`,
          );
        }
      }
    }
    return walk;
  } finally {
    api.close();
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * Walks the types reachable from exported values, tracking whether each one is passed into Void
 * (an input) or handed to the app. A parameter flips the direction and a return keeps it, so the
 * options of a callback's returned object are inputs while the arguments Void passes to it are not.
 */
class PublicInputWalk {
  readonly rejectingUndefined: Array<string> = [];
  readonly optionalFields: Array<string> = [];
  private readonly checker: Checker;
  private readonly undefinedId: number;
  private readonly seen = new Set<string>();
  private readonly queue: Array<{ type: Type; input: boolean; path: string }> = [];
  private readonly packagesPrefix = `${toSlash(packagesDir).toLowerCase()}/`;

  constructor(checker: Checker) {
    this.checker = checker;
    this.undefinedId = checker.getUndefinedType().id;
  }

  visitExport(type: Type | undefined, path: string): void {
    this.visit(type, false, path);
    for (let next = this.queue.pop(); next; next = this.queue.pop()) {
      this.step(next.type, next.input, next.path);
    }
  }

  private visit(type: Type | undefined, input: boolean, path: string): void {
    if (type) {
      this.queue.push({ type, input, path });
    }
  }

  private markSeen(key: string): boolean {
    if (this.seen.has(key)) {
      return false;
    }
    this.seen.add(key);
    return true;
  }

  /** Declarations in a package's build output, which is what apps compile against. */
  private isBuiltDeclaration(path: string | undefined): boolean {
    const lower = path?.toLowerCase();
    return (
      !!lower?.startsWith(this.packagesPrefix) &&
      /^[^/]+\/dist\//.test(lower.slice(this.packagesPrefix.length))
    );
  }

  /** Cloudflare's own declarations, which the build copies into files of their own. */
  private isCopiedFromCloudflare(path: string | undefined): boolean {
    return (
      this.isBuiltDeclaration(path) &&
      /\/dist\/cloudflare(?:-modules|-own|-packages-[^/]+)?\.d\.m?ts$/.test(path ?? '')
    );
  }

  private isVoidDeclaration(path: string | undefined): boolean {
    return this.isBuiltDeclaration(path) && !this.isCopiedFromCloudflare(path);
  }

  /** Third-party declarations, apart from TypeScript's own libraries such as `Partial`. */
  private isThirdParty(path: string | undefined): boolean {
    return (
      !!path &&
      (this.isCopiedFromCloudflare(path) ||
        (path.includes('/node_modules/') && !/\/lib\.[^/]+\.d\.ts$/.test(path)))
    );
  }

  private acceptsUndefined(type: Type): boolean {
    if (type.flags & TypeFlags.AnyOrUnknown || type.id === this.undefinedId) {
      return true;
    }
    // Inside `undefined extends T ? ...`, TypeScript writes `T | undefined` as `T | (T & undefined)`.
    return (
      type.isUnionType() &&
      type
        .getTypes()
        .some(
          (member) =>
            member.id === this.undefinedId ||
            (member.isIntersectionType() &&
              member.getTypes().some((part) => part.id === this.undefinedId)),
        )
    );
  }

  private step(type: Type, input: boolean, path: string): void {
    const { checker } = this;
    if (!this.markSeen(`${type.id}:${input}`)) {
      return;
    }
    if (type.isUnionType() || type.isIntersectionType()) {
      for (const member of type.getTypes()) {
        this.visit(member, input, path);
      }
      return;
    }
    if (type.isConditionalType()) {
      // Both branches: route options such as `BodyOption` depend on the app's routes.
      if (!this.isThirdParty(type.getAliasSymbol()?.declarations[0]?.path)) {
        this.visit(type.getTrueType(), input, path);
        this.visit(type.getFalseType(), input, path);
      }
      return;
    }
    if (type.isTypeParameter() || type.isIndexedAccessType() || type.isSubstitutionType()) {
      this.visit(checker.getBaseConstraintOfType(type), input, path);
      return;
    }
    if (!(type.flags & TypeFlags.Object)) {
      return;
    }
    const alias = type.getAliasSymbol();
    if (
      input &&
      alias &&
      returnedResults.has(alias.name) &&
      this.isVoidDeclaration(alias.declarations[0]?.path)
    ) {
      this.visit(type, false, path);
      return;
    }
    const owner = type.getSymbol() ?? alias;
    const ownerPath = owner?.declarations[0]?.path;
    if (this.isThirdParty(ownerPath)) {
      return;
    }
    if (type.isTypeReference()) {
      for (const argument of checker.getTypeArguments(type)) {
        this.visit(argument, input, `${path}<>`);
      }
    }
    for (const argument of type.getAliasTypeArguments()) {
      this.visit(argument, input, `${path}<>`);
    }
    // Instantiations of one Void generic share its declarations, and builder chains such as
    // `.optional().default()` instantiate without end, so each declaration is walked once.
    // Library generics such as `Partial` map other types, so each of their instantiations is.
    if (
      owner &&
      this.isVoidDeclaration(ownerPath) &&
      !this.markSeen(`symbol:${owner.id}:${input}`)
    ) {
      return;
    }
    for (const kind of [SignatureKind.Call, SignatureKind.Construct]) {
      for (const signature of checker.getSignaturesOfType(type, kind)) {
        for (const parameter of signature.getParameters()) {
          this.visit(checker.getTypeOfSymbol(parameter), !input, `${path}(${parameter.name})`);
        }
        this.visit(checker.getReturnTypeOfSignature(signature), input, `${path}()`);
      }
    }
    for (const info of checker.getIndexInfosOfType(type)) {
      // `[]` for an array element, `{}` for a record value.
      const step = info.keyType.flags & TypeFlags.NumberLike ? '[]' : '{}';
      this.visit(info.valueType, input, `${path}${step}`);
    }
    for (const property of checker.getPropertiesOfType(type)) {
      // Third-party fields, such as those of `ResponseInit`, are not Void's to type.
      if (!this.isVoidDeclaration(property.declarations[0]?.path)) {
        continue;
      }
      const propertyType = checker.getTypeOfSymbol(property);
      const propertyPath = `${path}.${property.name}`;
      if (input && property.flags & SymbolFlags.Optional && propertyType) {
        this.optionalFields.push(propertyPath);
        if (!this.acceptsUndefined(propertyType)) {
          this.rejectingUndefined.push(propertyPath);
        }
      }
      this.visit(propertyType, input, propertyPath);
    }
  }
}
