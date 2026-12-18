import { glob, readFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { parseSync } from 'vite';
import { describe, expect, it } from 'vite-plus/test';
import { PlatformHeader } from '../../src/platform-headers.ts';
import { VOID_HEADER_SPECS } from '../../src/void-header-specs.ts';
import type { VoidHeaderSpec } from '../../src/void-headers.ts';

/**
 * Void's packages name `X-Void-*` and `Void-*` headers only through `@void/edge`'s registry, so
 * every header has a declared trust level. Apps are not scanned and read headers as before.
 * Record: `platform/meta/design-docs/0103-void-http-headers.md`.
 */

const root = resolve(import.meta.dirname, '../../../..');
const registryFiles = new Set([
  'packages/edge/src/void-headers.ts',
  'packages/edge/src/platform-headers.ts',
  // Spells unregistered names on purpose, to prove the check catches them.
  'packages/edge/test/unit/void-headers.test.ts',
]);
const baselineFile = 'packages/edge/test/unit/void-headers-baseline.json';

const specs: ReadonlyArray<VoidHeaderSpec> = VOID_HEADER_SPECS;

/** Every name a spec answers to, lowercased: today's name, older names and the planned name. */
function namesOf(spec: VoidHeaderSpec): Array<string> {
  return [spec.name, ...(spec.legacy ?? []), ...(spec.next ? [spec.next] : [])].map((name) =>
    name.toLowerCase(),
  );
}

const registered = new Set(specs.flatMap(namesOf));
/**
 * An asserted and a credential name no entry will use. Tests may spell them to prove that a prefix
 * rule, not a list of names, strips a header Void hasn't registered yet. Production code still may
 * not.
 */
const UNREGISTERED_TEST_HEADERS = new Set(['void-future', 'x-void-auth-future']);
const enforced = new Set(specs.filter((spec) => spec.level !== 'standard').flatMap(namesOf));

const HEADER_METHODS = new Set(['get', 'set', 'has', 'delete', 'append', 'getAll', 'header']);
const RESERVED_TOKEN = /^(?:x-void[a-z0-9-]*|void-[a-z0-9-]+)$/i;

const escape = (name: string) => name.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
const bounded = (body: string, flags: string) =>
  new RegExp(`(?<![A-Za-z0-9-])(?:${body})(?![A-Za-z0-9/-])`, flags);
/** A registered name, or any `x-void` token, anywhere in a literal. */
const ENFORCED_ANYWHERE = bounded(
  [...enforced]
    .sort((a, b) => b.length - a.length)
    .map(escape)
    .concat('x-void[a-z0-9-]*')
    .join('|'),
  'gi',
);
/**
 * A header-shaped `X-Void-…` or `Void-Name` anywhere in a literal. Case-sensitive and not followed
 * by `/`, so prose like "Void-managed" and the `Void-Security-Webhook/1` user agent pass.
 */
const CANONICAL_ANYWHERE = bounded(
  '[xX]-[vV][oO][iI][dD][A-Za-z0-9-]*|Void-[A-Z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*',
  'g',
);
/** A template piece that ends where a dynamic header name would start. */
const DYNAMIC_TAIL = /(?:^|[^A-Za-z0-9-])(?:[xX]-[vV][oO][iI][dD]-|Void-)$/;

type Violation = { file: string; line: number; text: string };
type AstNode = { type: string; start: number; [key: string]: unknown };

const isNode = (value: unknown): value is AstNode =>
  typeof value === 'object' && value !== null && typeof (value as AstNode).type === 'string';

const isNamedHeaders = (node: unknown): boolean =>
  isNode(node) && node.type === 'Identifier' && String(node.name).toLowerCase().endsWith('headers');

/**
 * Whether a string literal is used as a header name: the first argument of a `Headers` method or
 * `c.req.header()`, or a key of a `headers` object or `new Headers()` init.
 */
function isHeaderPosition(node: AstNode, parents: ReadonlyArray<AstNode>): boolean {
  const parent = parents.at(-1);
  if (parent?.type === 'CallExpression') {
    const callee = parent.callee as AstNode;
    const [first] = parent.arguments as Array<AstNode>;
    return (
      first === node &&
      callee.type === 'MemberExpression' &&
      HEADER_METHODS.has(String((callee.property as AstNode).name))
    );
  }
  if (parent?.type === 'Property' && parent.key === node) {
    const owner = parents.at(-3);
    return (
      (owner?.type === 'Property' && isNamedHeaders(owner.key)) ||
      (owner?.type === 'VariableDeclarator' && isNamedHeaders(owner.id)) ||
      (owner?.type === 'NewExpression' &&
        isNode(owner.callee) &&
        owner.callee.type === 'Identifier' &&
        owner.callee.name === 'Headers')
    );
  }
  return false;
}

/**
 * Production code may not spell a reserved header at all: it uses `VoidHeader.<Key>.name`. Test
 * code may spell one only if it is registered, so tests can't exercise a header the registry
 * doesn't know. Pass `text` to scan source that isn't on disk.
 */
function scan(file: string, production: boolean, text: string) {
  // Parsing is most of this test's time, so skip files that can't hold a violation.
  if (
    !(
      production
        ? /x-void|void-|x-isr-cache|x-health-check|x-agent-token/i
        : /[xX]-[vV][oO][iI][dD]|Void-[A-Z]/
    ).test(text)
  ) {
    return [];
  }
  const { program } = parseSync(file, text, { lang: file.endsWith('x') ? 'tsx' : 'ts' });
  const violations: Array<Violation> = [];
  const check = (node: AstNode, parents: ReadonlyArray<AstNode>) => {
    const quasis = node.type === 'TemplateLiteral' ? (node.quasis as Array<AstNode>) : [];
    const pieces =
      node.type === 'Literal' && typeof node.value === 'string'
        ? [node.value]
        : quasis.map((quasi) => String((quasi.value as { cooked: string }).cooked));
    const names = new Set<string>();
    for (const [index, piece] of pieces.entries()) {
      const found = production
        ? [...piece.matchAll(ENFORCED_ANYWHERE), ...piece.matchAll(CANONICAL_ANYWHERE)]
        : [...piece.matchAll(CANONICAL_ANYWHERE)].filter(
            (match) =>
              !registered.has(match[0].toLowerCase()) &&
              !UNREGISTERED_TEST_HEADERS.has(match[0].toLowerCase()),
          );
      for (const match of found) {
        names.add(match[0]);
      }
      if (production && index < pieces.length - 1 && DYNAMIC_TAIL.test(piece)) {
        names.add(`${piece.slice(-12)}\${…}`);
      }
    }
    if (
      production &&
      pieces.length === 1 &&
      RESERVED_TOKEN.test(pieces[0]) &&
      isHeaderPosition(node, parents)
    ) {
      names.add(pieces[0]);
    }
    if (names.size === 0) {
      return;
    }
    const line = text.slice(0, node.start).split('\n').length;
    for (const name of names) {
      violations.push({ file, line, text: name });
    }
  };
  const visit = (node: AstNode, parents: Array<AstNode>) => {
    check(node, parents);
    parents.push(node);
    for (const [key, child] of Object.entries(node)) {
      if (key === 'type' || key === 'start' || key === 'end') {
        continue;
      }
      for (const item of Array.isArray(child) ? child : [child]) {
        if (isNode(item)) {
          visit(item, parents);
        }
      }
    }
    parents.pop();
  };
  visit(program as unknown as AstNode, []);
  return violations;
}

/** File → the exact names it may still spell. Each phase removes the names it migrates. */
type Baseline = Readonly<Record<string, ReadonlyArray<string>>>;

const readBaseline = async (): Promise<Baseline> =>
  (JSON.parse(await readFile(join(root, baselineFile), 'utf8')) as { files: Baseline }).files;

/**
 * Violations the baseline doesn't list, and baseline names no longer found. A new name in a
 * baselined file is unexpected, so the baseline can't hide one.
 */
function compareToBaseline(violations: ReadonlyArray<Violation>, baseline: Baseline) {
  const found = new Set(violations.map(({ file, text }) => `${file}\0${text}`));
  return {
    unexpected: violations.flatMap(({ file, line, text }) =>
      baseline[file]?.includes(text) ? [] : [`${file}:${line} ${text}`],
    ),
    stale: Object.entries(baseline).flatMap(([file, names]) =>
      names.flatMap((name) => (found.has(`${file}\0${name}`) ? [] : [`${file} ${name}`])),
    ),
  };
}

async function listFiles(patterns: ReadonlyArray<string>): Promise<Array<string>> {
  const paths: Array<string> = [];
  for await (const path of glob(patterns, {
    cwd: root,
    exclude: (path) =>
      /(?:^|[\\/])(?:node_modules|dist|fixtures|\.void|\.wrangler)(?:[\\/]|$)/.test(String(path)),
  })) {
    const file = relative(root, resolve(root, path)).split(sep).join('/');
    if (!registryFiles.has(file) && !file.endsWith('.d.ts')) {
      paths.push(file);
    }
  }
  return paths.sort();
}

const SOURCE = ['packages/*/src/**/*.{ts,tsx,mts}', 'platform/packages/*/src/**/*.{ts,tsx,mts}'];
const SCRIPTS = ['platform/scripts/*.ts'];
const TESTS = ['packages/*/test/**/*.{ts,tsx}', 'platform/packages/*/test/**/*.{ts,tsx}'];

describe('Void header registry', () => {
  it('keeps platform-only headers out of the public root', async () => {
    const edge = await import('../../src/index.ts');
    expect(Object.keys(edge)).not.toContain('PlatformHeader');
    const root = new Set(Object.keys(edge.VoidHeader));
    expect(Object.keys(PlatformHeader).filter((key) => root.has(key))).toEqual([]);
  });

  it('declares each name once, except a current name that credentials split by `next`', () => {
    const current = specs.map((spec) => spec.name.toLowerCase());
    const later = specs.flatMap((spec) => namesOf(spec).slice(1));
    const all = [...current, ...later];
    // A later or older name belongs to one entry and is nobody's current name.
    expect(later.filter((name) => all.indexOf(name) !== all.lastIndexOf(name))).toEqual([]);
    // Entries may share today's name only when each moves to its own name.
    const shared = specs.filter(
      (spec) => current.filter((n) => n === spec.name.toLowerCase()).length > 1,
    );
    expect(shared.filter((spec) => spec.level !== 'credential' || !spec.next)).toEqual([]);
  });

  // Parses every production and test source in the repository, hence the longer timeout.
  it('is the only place Void spells a reserved header name', async () => {
    const scanFiles = async (files: ReadonlyArray<string>, production: boolean) =>
      (
        await Promise.all(
          files.map(async (file) =>
            scan(file, production, await readFile(join(root, file), 'utf8')),
          ),
        )
      ).flat();
    const violations = [
      ...(await scanFiles([...(await listFiles(SOURCE)), ...(await listFiles(SCRIPTS))], true)),
      ...(await scanFiles(await listFiles(TESTS), false)),
    ];
    const { unexpected, stale } = compareToBaseline(violations, await readBaseline());
    expect(
      unexpected,
      'Name Void headers through VoidHeader or PlatformHeader in @void/edge',
    ).toEqual([]);
    // The baseline only shrinks: a migrated name must leave it.
    expect(stale, `Remove these from ${baselineFile}`).toEqual([]);
  }, 60_000);

  it('fails on a new header name in a file the baseline already lists', async () => {
    const file = 'platform/packages/dispatch/src/index.ts';
    const baseline = await readBaseline();
    expect(baseline[file]).toBeDefined();
    const text = `${await readFile(join(root, file), 'utf8')}\nh.get('X-Void-Brand-New-Trusted');\n`;
    const { unexpected } = compareToBaseline(scan(file, true, text), baseline);
    expect(unexpected.map((entry) => entry.split(' ').at(-1))).toEqual([
      'X-Void-Brand-New-Trusted',
    ]);
  });

  it('lists every public header on the reference page under its current name', async () => {
    const page = (await readFile(join(root, 'docs/reference/headers.md'), 'utf8')).toLowerCase();
    const missing = specs.flatMap((spec) =>
      spec.public && !page.includes(`\`${spec.name.toLowerCase()}\``) ? [spec.name] : [],
    );
    expect(missing).toEqual([]);
    const named = [...page.matchAll(/`((?:x-void|void)-[a-z0-9-]*[a-z0-9])`/g)].map(
      (match) => match[1],
    );
    expect(named.filter((name) => !registered.has(name))).toEqual([]);
  });
});
