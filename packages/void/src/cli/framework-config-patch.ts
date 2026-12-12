import { walk } from 'estree-walker';
import MagicString from 'magic-string';
import { parseSync } from 'vite';
import { bindingNames, bindingResolver } from '../shared/ast-bindings.ts';
import { isIdentifier, isMemberExpression, moduleExportName } from '../shared/ast.ts';
import type { AstNode } from '../shared/ast.ts';
import { staticLiteral } from '../shared/static-exports.ts';
import { configObject, lineIndent, nodeValue, unwrap } from './vite-config-patch.ts';
import type { Node } from './vite-config-patch.ts';

const GENERATED_CONFIG_PATH = './.void-wrangler.jsonc';
const ASTRO_ADAPTER_PACKAGE = '@astrojs/cloudflare';

/**
 * A framework config after Void's edits. `added` names what the source gained
 * and is empty when the config was complete already. `conflicts` says why the
 * source cannot be edited safely; the file then stays as it is.
 */
export type ConfigPatchResult =
  | { code: string; added: Array<string> }
  | { conflicts: Array<string> };

type Comment = { value: string; start: number; end: number };

/** A named import or a static property of a namespace import. */
function referenceName(node: Node | undefined): string | undefined {
  if (isIdentifier(node)) {
    return node.name;
  }
  if (isMemberExpression(node) && isIdentifier(node.object)) {
    const key = node.computed ? staticLiteral(node.property) : moduleExportName(node.property);
    if (typeof key === 'string') {
      return `${node.object.name}.${key}`;
    }
  }
  return undefined;
}

function callName(node: Node | null | undefined): string | undefined {
  const call = unwrap(node ?? undefined);
  return call?.type === 'CallExpression' ? referenceName(unwrap(call.callee)) : undefined;
}

/** Whether an object entry sets a name that the source does not show. */
function setsAnyName(entry: Node): boolean {
  return entry.type === 'SpreadElement' || entry.computed === true;
}

/** The first indentation step that the source uses, or two spaces. */
function indentUnit(code: string): string {
  // A block comment's continuation lines start with one space before `*`.
  const indent = /^([ \t]+)[^\s*]/m.exec(code)?.[1];
  if (!indent) {
    return '  ';
  }
  return indent.startsWith('\t') ? '\t' : indent;
}

/**
 * The edits planned for one config source. Each edit inserts text and keeps
 * what the author wrote. None is applied when one part of the config cannot be
 * edited safely, because a half-configured framework can fail on every request.
 */
class ConfigEdit {
  readonly conflicts: Array<string> = [];
  /** Reasons that count only when an edit is planned: the config may be complete as it is. */
  private readonly doubts: Array<string> = [];
  /** What the planned edits add, for the summary of the run. */
  readonly added: Array<string> = [];
  readonly program: Node;
  private readonly code: string;
  private readonly comments: ReadonlyArray<Comment>;
  private readonly imports: Array<Node>;
  private readonly eol: string;
  private readonly indent: string;
  private readonly quote: string;
  private readonly semicolon: string;
  private readonly newImports: Array<string> = [];
  /** New first entries of object and array literals. */
  private readonly entries = new Map<Node, Array<string>>();
  /** The argument for calls that have none. */
  private readonly callArguments = new Map<Node, string>();

  constructor(code: string, program: Node, comments: ReadonlyArray<Comment>) {
    this.code = code;
    this.program = program;
    this.comments = comments;
    this.imports = (program.body ?? []).filter((node) => node.type === 'ImportDeclaration');
    this.eol = code.includes('\r\n') ? '\r\n' : '\n';
    this.indent = indentUnit(code);
    const firstSource = this.imports[0]?.source;
    this.quote = firstSource && code[firstSource.start] === '"' ? '"' : "'";
    const statement =
      this.imports.at(-1) ?? program.body?.find((node) => node.type === 'ExportDefaultDeclaration');
    this.semicolon = !statement || code[statement.end - 1] === ';' ? ';' : '';
  }

  conflict(reason: string): void {
    this.conflicts.push(reason);
  }

  /** `value` as a string literal in the quotes that the source uses. */
  string(value: string): string {
    return `${this.quote}${value}${this.quote}`;
  }

  /**
   * The property that decides `name` in `object`, whatever its kind, or
   * `'absent'` when the object leaves the key to a new entry. `label` names the
   * key in a conflict.
   *
   * A spread or computed key can set any name, and the last entry wins.
   * Without the property, one may set the key already, or override an entry
   * added at the start: a conflict, like a key that is set more than once.
   * After the property, one may replace its value. The property is returned
   * then, and the doubt becomes a conflict only if an edit is planned, since
   * a config that needs no edit may work as it is.
   */
  lookup(object: Node, name: string, label: string): Node | 'absent' | 'conflict' {
    const entries = object.properties ?? [];
    const [property, ...duplicates] = entries.filter(
      (entry) =>
        entry.type === 'Property' &&
        !entry.computed &&
        (entry.key?.name === name || entry.key?.value === name),
    );
    if (duplicates.length > 0) {
      this.conflict(`The config sets ${label} more than once.`);
      return 'conflict';
    }
    if (!property) {
      if (entries.some(setsAnyName)) {
        this.conflict(`A spread or computed key may already set ${label}.`);
        return 'conflict';
      }
      return 'absent';
    }
    if (entries.slice(entries.indexOf(property) + 1).some(setsAnyName)) {
      this.doubts.push(`A spread or computed key after ${label} may replace it.`);
    }
    return property;
  }

  /** The local name of the default import from `source`. */
  defaultImport(source: string): string | undefined {
    return this.importSpecifiers(source).find(
      (specifier) => specifier.type === 'ImportDefaultSpecifier',
    )?.local?.name;
  }

  /** All the ways this config imports a value, including namespace imports. */
  namedImports(source: string, name: string): Map<AstNode, string> {
    const imports = new Map<AstNode, string>();
    for (const specifier of this.importSpecifiers(source)) {
      const local = specifier.local?.name;
      if (!local || specifier.importKind === 'type') {
        continue;
      }
      if (specifier.type === 'ImportNamespaceSpecifier') {
        imports.set(specifier, `${local}.${name}`);
      } else if (moduleExportName(specifier.imported) === name) {
        imports.set(specifier, local);
      }
    }
    return imports;
  }

  /**
   * Plan `import <clause> from "<source>"`, which declares `name`. Returns
   * false when the module already declares that name.
   */
  addImport(clause: string, name: string, source: string): boolean {
    for (const statement of this.program.body ?? []) {
      const declaration = statement.type.startsWith('Export')
        ? (statement.declaration ?? statement)
        : statement;
      if (
        bindingNames(declaration.id).includes(name) ||
        declaration.specifiers?.some((specifier) => specifier.local?.name === name) ||
        declaration.declarations?.some((declarator) => bindingNames(declarator.id).includes(name))
      ) {
        this.conflict(`The name \`${name}\` is already in use.`);
        return false;
      }
    }
    this.newImports.push(`import ${clause} from ${this.string(source)}${this.semicolon}`);
    return true;
  }

  /** Plan `entry` as a new first entry of an object or array literal. */
  prepend(container: Node, entry: string): void {
    this.entries.set(container, [...(this.entries.get(container) ?? []), entry]);
  }

  /** Plan `argument` for a call that has no arguments. */
  setArgument(call: Node, argument: string): void {
    this.callArguments.set(call, argument);
  }

  finish(): ConfigPatchResult {
    // New imports only come with an entry or an argument.
    const planned = this.entries.size > 0 || this.callArguments.size > 0;
    const conflicts = planned ? [...this.conflicts, ...this.doubts] : this.conflicts;
    if (conflicts.length > 0) {
      return { conflicts };
    }
    const source = new MagicString(this.code);
    for (const [container, entries] of this.entries) {
      this.writeEntries(source, container, entries);
    }
    for (const [call, argument] of this.callArguments) {
      source.appendLeft(call.end - 1, argument);
    }
    this.writeImports(source);
    return { code: source.toString(), added: this.added };
  }

  private importSpecifiers(source: string): Array<Node> {
    return this.imports
      .filter((node) => node.source?.value === source && node.importKind !== 'type')
      .flatMap((node) => node.specifiers ?? []);
  }

  private writeEntries(source: MagicString, container: Node, entries: Array<string>): void {
    const { code, eol } = this;
    const open = container.start + 1;
    const close = container.end - 1;
    const inner = code.slice(open, close);

    if (inner.trim() === '') {
      const outer = lineIndent(code, container.start);
      // One entry fits on the line. Several get a line each.
      const single = container.type === 'ObjectExpression' ? ` ${entries[0]} ` : entries[0];
      const text =
        entries.length === 1
          ? single
          : `${entries.map((entry) => `${eol}${outer}${this.indent}${entry},`).join('')}${eol}${outer}`;
      if (inner === '') {
        source.appendLeft(open, text);
      } else {
        source.overwrite(open, close, text);
      }
      return;
    }

    if (/^[ \t]*\r?\n/.test(inner)) {
      // The literal has a line per entry. Indent the new lines like its first entry.
      const first = (container.properties ?? container.elements ?? []).find(
        (entry) => entry !== null,
      );
      const indent = first
        ? lineIndent(code, first.start)
        : `${lineIndent(code, container.start)}${this.indent}`;
      source.appendLeft(open, entries.map((entry) => `${eol}${indent}${entry},`).join(''));
      return;
    }

    const list = entries.join(', ');
    source.appendLeft(open, /^[ \t]/.test(inner) ? ` ${list},` : `${list}, `);
  }

  private writeImports(source: MagicString): void {
    if (this.newImports.length === 0) {
      return;
    }
    const { code, eol } = this;
    const lastImport = this.imports.at(-1);
    let position = lastImport?.end ?? this.headerEnd();
    // Keep trailing comments with the import. The next newline can be inside a
    // block comment or inside a statement that starts on the same line.
    if (position > 0) {
      for (const comment of this.comments) {
        if (comment.start < position) {
          continue;
        }
        if (!/^[ \t]*$/.test(code.slice(position, comment.start))) {
          break;
        }
        position = comment.end;
      }
    }
    const gap = position > 0 ? (/^[ \t]*(?:\r?\n)?/.exec(code.slice(position))?.[0] ?? '') : '';
    const lines = this.newImports.map((statement) => `${statement}${eol}`).join('');
    const before = position > 0 ? eol : '';
    // Without earlier imports, keep a blank line between the new ones and the code.
    const rest = code.slice(position + gap.length);
    const after = lastImport || rest === '' || /^\r?\n/.test(rest) ? '' : eol;
    source.remove(position, position + gap.length);
    source.appendLeft(position, `${before}${lines}${after}`);
  }

  /** Where code can start: after the hashbang and the comments that only work at the top. */
  private headerEnd(): number {
    const { code } = this;
    const firstStatement = this.program.body?.[0]?.start ?? code.length;
    const pragma = this.comments
      .filter(
        (comment) =>
          comment.end <= firstStatement &&
          ((comment.start === 0 && code.startsWith('#!')) ||
            /^\s*@ts-(?:no)?check\b|^\/\s*<reference\b/.test(comment.value)),
      )
      .at(-1);
    return pragma?.end ?? 0;
  }
}

/** Parse `code` for editing. Returns undefined when it has a syntax error. */
function parseConfig(filePath: string, code: string): ConfigEdit | undefined {
  try {
    // The parser reports syntax errors instead of throwing them.
    const result = parseSync(filePath, code);
    if (result.errors.length > 0) {
      return undefined;
    }
    return new ConfigEdit(code, result.program as Node, result.comments);
  } catch {
    return undefined;
  }
}

/** Set `adapter` to Astro's Cloudflare adapter, reading Void's generated Cloudflare config. */
function addAstroAdapter(edit: ConfigEdit, config: Node): void {
  const configPath = `configPath: ${edit.string(GENERATED_CONFIG_PATH)}`;
  const imported = edit.defaultImport(ASTRO_ADAPTER_PACKAGE);
  const adapter = edit.lookup(config, 'adapter', '`adapter`');
  if (adapter === 'conflict') {
    return;
  }
  if (adapter === 'absent') {
    const name = imported ?? 'cloudflare';
    if (imported || edit.addImport(name, name, ASTRO_ADAPTER_PACKAGE)) {
      edit.prepend(config, `adapter: ${name}({ ${configPath} })`);
      edit.added.push('the Cloudflare adapter');
    }
    return;
  }

  const call = unwrap(nodeValue(adapter));
  if (!imported || !call || callName(call) !== imported) {
    edit.conflict('`adapter` is set to something other than the Cloudflare adapter.');
    return;
  }
  const callArguments = call.arguments ?? [];
  if (callArguments.length === 0) {
    edit.setArgument(call, `{ ${configPath} }`);
    edit.added.push("the adapter's configPath");
    return;
  }
  const options = unwrap(callArguments[0]);
  if (callArguments.length > 1 || options?.type !== 'ObjectExpression') {
    edit.conflict("The Cloudflare adapter's options are not an object literal.");
    return;
  }

  const path = edit.lookup(options, 'configPath', "the Cloudflare adapter's `configPath`");
  if (path === 'conflict') {
    return;
  }
  if (path === 'absent') {
    edit.prepend(options, configPath);
    edit.added.push("the adapter's configPath");
    return;
  }
  const value = unwrap(nodeValue(path))?.value;
  if (typeof value !== 'string' || value.replace(/^\.\//, '') !== '.void-wrangler.jsonc') {
    edit.conflict(`The Cloudflare adapter's \`configPath\` is not \`${GENERATED_CONFIG_PATH}\`.`);
  }
}

/** Check the whole module for indirect registrations, including mutations and integration hooks. */
function referencesPluginImport(program: Node, imports: ReadonlyMap<AstNode, string>): boolean {
  if (imports.size === 0) {
    return false;
  }
  const resolve = bindingResolver(program);
  let found = false;
  walk(program as Parameters<typeof walk>[0], {
    enter(raw, parent, key) {
      const node = raw as AstNode;
      if (found || node.type === 'ImportDeclaration') {
        this.skip();
        return;
      }
      if (!isIdentifier(node)) {
        return;
      }
      if ((key === 'key' || key === 'property') && !(parent as AstNode).computed) {
        return;
      }
      const binding = resolve(node, node.name);
      if (binding && imports.has(binding)) {
        found = true;
      }
    },
  });
  return found;
}

/** Add `voidPlugin()` to the `vite.plugins` array of a framework config. */
function addVitePlugin(edit: ConfigEdit, config: Node): void {
  const imports = edit.namedImports('void', 'voidPlugin');
  const names = [...imports.values()];
  const name = names[0] ?? 'voidPlugin';
  const add = (container: Node, entry: string): void => {
    // An unconditional call could duplicate or override a conditional registration.
    if (referencesPluginImport(edit.program, imports)) {
      edit.conflict('`vite.plugins` may already include `voidPlugin()`.');
      return;
    }
    if (imports.size > 0 || edit.addImport('{ voidPlugin }', name, 'void')) {
      edit.prepend(container, entry);
      edit.added.push('voidPlugin()');
    }
  };

  const vite = edit.lookup(config, 'vite', '`vite`');
  if (vite === 'conflict') {
    return;
  }
  if (vite === 'absent') {
    add(config, `vite: { plugins: [${name}()] }`);
    return;
  }

  const viteOptions = unwrap(nodeValue(vite));
  if (viteOptions?.type !== 'ObjectExpression') {
    edit.conflict('`vite` is not an object literal.');
    return;
  }
  const plugins = edit.lookup(viteOptions, 'plugins', '`vite.plugins`');
  if (plugins === 'conflict') {
    return;
  }
  if (plugins === 'absent') {
    add(viteOptions, `plugins: [${name}()]`);
    return;
  }

  const list = unwrap(nodeValue(plugins));
  if (list?.type !== 'ArrayExpression') {
    edit.conflict('`vite.plugins` is not an array literal.');
    return;
  }
  for (const element of list.elements ?? []) {
    const callee = callName(element?.type === 'SpreadElement' ? element.argument : element);
    if (callee && names.includes(callee)) {
      return;
    }
  }
  add(list, `${name}()`);
}

/**
 * Add what Void needs to an Astro config: the Cloudflare adapter, reading
 * Void's generated Cloudflare config, and `voidPlugin()` in `vite.plugins`.
 * Without the adapter, Astro renders in Node and every page fails on the
 * `cloudflare:workers` import of the middleware that Void adds in development.
 */
export function patchAstroConfig(filePath: string, code: string): ConfigPatchResult {
  const edit = parseConfig(filePath, code);
  if (!edit) {
    return { conflicts: ['The file has a syntax error.'] };
  }
  const config = configObject(edit.program);
  if (!config) {
    return { conflicts: ['Void could not find the exported config object.'] };
  }
  addAstroAdapter(edit, config);
  addVitePlugin(edit, config);
  return edit.finish();
}
