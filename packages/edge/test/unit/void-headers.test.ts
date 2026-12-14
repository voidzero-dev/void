import { globSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { parseSync } from 'vite';
import { describe, expect, it } from 'vite-plus/test';
import {
  stripAtVoidEdge,
  stripRequestAtVoidEdge,
  VOID_HEADER_SPECS,
  VoidHeader,
} from '../../src/void-headers.ts';
import type { VoidHeaderSpec } from '../../src/void-headers.ts';

/**
 * Void's packages name `X-Void-*` and `Void-*` headers only through `@void/edge`'s registry, so
 * every header has a declared trust level. Apps are not scanned and read headers as before.
 * Record: `platform/meta/design-docs/0103-void-http-headers.md`.
 */

const root = resolve(import.meta.dirname, '../../../..');
const registryFile = 'packages/edge/src/void-headers.ts';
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
const RESERVED_CANONICAL = /^(?:[xX]-[vV][oO][iI][dD][a-zA-Z0-9-]*|Void-[A-Z][A-Za-z0-9-]*)$/;
const RESERVED_HEAD = /^(?:[xX]-[vV][oO][iI][dD]|Void-[A-Z])/;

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
  const candidate = production
    ? /x-void|void-|x-isr-cache|x-health-check|x-agent-token/i
    : /[xX]-[vV][oO][iI][dD]|Void-[A-Z]/;
  if (!candidate.test(text)) {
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
    const value =
      node.type === 'Literal' && typeof node.value === 'string'
        ? node.value
        : quasis.length === 1
          ? String((quasis[0].value as { cooked: string }).cooked)
          : undefined;
    if (value !== undefined) {
      const lower = value.toLowerCase();
      if (production) {
        if (
          RESERVED_CANONICAL.test(value) ||
          enforced.has(lower) ||
          (RESERVED_TOKEN.test(value) && isHeaderPosition(node, parents))
        ) {
          report(node, value);
        }
      } else if (RESERVED_CANONICAL.test(value) && !registered.has(lower)) {
        report(node, value);
      }
    } else if (production && quasis.length > 1) {
      const head = String((quasis[0].value as { cooked: string }).cooked);
      if (RESERVED_HEAD.test(head)) {
        report(node, `${head}\${…}`);
      }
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
    .filter((path) => path !== registryFile && !path.endsWith('.d.ts'))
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
            : target.startsWith('X-Void-') && !target.startsWith('X-Void-Auth-');
      return fits ? [] : [target];
    });
    expect(misfits).toEqual([]);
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
      'Name Void headers through VoidHeader in packages/edge/src/void-headers.ts',
    ).toEqual([]);
    // The baseline only shrinks: a migrated file must leave it.
    expect([...baseline].filter((file) => !offending.has(file))).toEqual([]);
  }, 30_000);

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

describe('stripAtVoidEdge', () => {
  it('deletes every Void- header, every asserted name and, on requests, every credential prefix', () => {
    const headers = new Headers({
      'void-anything': '1',
      [VoidHeader.OriginalUrl.name]: 'https://evil.test/',
      [VoidHeader.SandboxPort.name]: '22',
      [VoidHeader.SetupAuth.name]: 'sig',
      [VoidHeader.Pages.name]: '1',
      [VoidHeader.Internal.name]: 'token',
      accept: 'text/html',
    });
    expect(stripAtVoidEdge(headers, 'request')).toBe(true);
    // Protocol headers pass, and credentials outside the prefix wait for their rename.
    expect([...headers.keys()].sort()).toEqual(
      ['accept', VoidHeader.Internal.name, VoidHeader.Pages.name]
        .map((n) => n.toLowerCase())
        .sort(),
    );
    expect(stripAtVoidEdge(headers, 'request')).toBe(false);
  });

  it('strips response headers by their own direction', () => {
    const headers = new Headers({
      'void-anything': '1',
      [VoidHeader.NoMatch.name]: '1',
      [VoidHeader.SharedCachePolicy.name]: 'v1',
      [VoidHeader.SetupAuth.name]: 'kept: not a response header',
      [VoidHeader.PagesBuild.name]: 'b1',
    });
    stripAtVoidEdge(headers, 'response');
    expect([...headers.keys()].sort()).toEqual(
      [VoidHeader.SetupAuth.name, VoidHeader.PagesBuild.name].map((n) => n.toLowerCase()).sort(),
    );
  });

  it('returns the same request when there is nothing to strip', () => {
    const clean = new Request('https://app.test/', { headers: { accept: 'text/html' } });
    expect(stripRequestAtVoidEdge(clean)).toBe(clean);
    const forged = new Request('https://app.test/', {
      method: 'POST',
      body: 'x',
      headers: { 'void-a': '1' },
    });
    const stripped = stripRequestAtVoidEdge(forged);
    expect(stripped.headers.has('void-a')).toBe(false);
    expect(stripped.method).toBe('POST');
  });
});
