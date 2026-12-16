import { globSync, readFileSync } from 'node:fs';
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
 * doesn't know.
 */
function scan(file: string, production: boolean): Array<Violation> {
  const text = readFileSync(join(root, file), 'utf8');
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
  const report = (node: AstNode, value: string) => {
    const line = text.slice(0, node.start).split('\n').length;
    violations.push({ file, line, text: value });
  };
  const check = (node: AstNode, parents: ReadonlyArray<AstNode>) => {
    const quasis = node.type === 'TemplateLiteral' ? (node.quasis as Array<AstNode>) : [];
    const pieces =
      node.type === 'Literal' && typeof node.value === 'string'
        ? [node.value]
        : quasis.map((quasi) => String((quasi.value as { cooked: string }).cooked));
    for (const [index, piece] of pieces.entries()) {
      const found = production
        ? [...piece.matchAll(ENFORCED_ANYWHERE), ...piece.matchAll(CANONICAL_ANYWHERE)]
        : [...piece.matchAll(CANONICAL_ANYWHERE)].filter(
            (match) => !registered.has(match[0].toLowerCase()),
          );
      for (const name of new Set(found.map((match) => match[0]))) {
        report(node, name);
      }
      if (production && index < pieces.length - 1 && DYNAMIC_TAIL.test(piece)) {
        report(node, `${piece.slice(-12)}\${…}`);
      }
    }
    if (
      production &&
      pieces.length === 1 &&
      RESERVED_TOKEN.test(pieces[0]) &&
      isHeaderPosition(node, parents)
    ) {
      report(node, pieces[0]);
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

function listFiles(patterns: ReadonlyArray<string>): Array<string> {
  return globSync(patterns, {
    cwd: root,
    exclude: (path) =>
      /(?:^|[\\/])(?:node_modules|dist|fixtures|\.void|\.wrangler)(?:[\\/]|$)/.test(String(path)),
  })
    .map((path) => relative(root, resolve(root, path)).split(sep).join('/'))
    .filter((path) => !registryFiles.has(path) && !path.endsWith('.d.ts'))
    .sort();
}

const SOURCE = ['packages/*/src/**/*.{ts,tsx,mts}', 'platform/packages/*/src/**/*.{ts,tsx,mts}'];
const SCRIPTS = ['platform/scripts/*.ts'];
const TESTS = ['packages/*/test/**/*.{ts,tsx}', 'platform/packages/*/test/**/*.{ts,tsx}'];

describe('Void header registry', () => {
  it('gives every header a name that fits its level, or a planned name that does', () => {
    const misfits = specs.flatMap((spec) => {
      const target = spec.next === undefined ? spec.name : spec.next;
      if (target === null || spec.level === 'standard') {
        return [];
      }
      const fits =
        spec.level === 'asserted'
          ? target.startsWith('Void-')
          : spec.level === 'credential'
            ? target.startsWith('X-Void-Auth-')
            : (target.startsWith('X-Void-') && !target.startsWith('X-Void-Auth-')) ||
              target.startsWith('X-VoidPages') ||
              target === 'X-ISR-Cache';
      return fits ? [] : [target];
    });
    expect(misfits).toEqual([]);
  });

  it('keeps platform-only headers out of the public root', async () => {
    const edge = await import('../../src/index.ts');
    expect(Object.keys(edge)).not.toContain('PlatformHeader');
    const root = new Set(Object.keys(edge.VoidHeader));
    expect(Object.keys(PlatformHeader).filter((key) => root.has(key))).toEqual([]);
  });

  it('declares each name once', () => {
    const all = specs.flatMap(namesOf);
    expect(all.filter((name, index) => all.indexOf(name) !== index)).toEqual([]);
  });

  // Parses every production and test source in the repository, hence the longer timeout.
  it('is the only place Void spells a reserved header name', () => {
    const baseline = new Set<string>(
      (JSON.parse(readFileSync(join(root, baselineFile), 'utf8')) as { files: Array<string> })
        .files,
    );
    const violations = [
      ...[...listFiles(SOURCE), ...listFiles(SCRIPTS)].flatMap((file) => scan(file, true)),
      ...listFiles(TESTS).flatMap((file) => scan(file, false)),
    ];
    const offending = new Set(violations.map((violation) => violation.file));
    const unexpected = violations.flatMap(({ file, line, text }) =>
      baseline.has(file) ? [] : [`${file}:${line} ${text}`],
    );
    expect(
      unexpected,
      'Name Void headers through VoidHeader or PlatformHeader in @void/edge',
    ).toEqual([]);
    // The baseline only shrinks: a migrated file must leave it.
    expect([...baseline].filter((file) => !offending.has(file))).toEqual([]);
  }, 60_000);

  it('lists every public header that already has its final name on the reference page', () => {
    const page = readFileSync(join(root, 'docs/reference/headers.md'), 'utf8');
    const missing = specs.flatMap((spec) =>
      spec.public && spec.next === undefined && !page.includes(`\`${spec.name}\``)
        ? [spec.name]
        : [],
    );
    expect(missing).toEqual([]);
    const named = [...page.matchAll(/`((?:X-Void|Void)-[A-Za-z0-9-]*[A-Za-z0-9])`/g)].map(
      (match) => match[1],
    );
    expect(named.filter((name) => !registered.has(name.toLowerCase()))).toEqual([]);
  });
});
