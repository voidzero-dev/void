import MagicString from 'magic-string';
import { parseSync } from 'vite';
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

function isCallTo(node: Node | null | undefined, name: string): boolean {
  const call = unwrap(node ?? undefined);
  return (
    call?.type === 'CallExpression' &&
    call.callee?.type === 'Identifier' &&
    call.callee.name === name
  );
}

/** Whether an object entry sets a name that the source does not show. */
function setsAnyName(entry: Node): boolean {
  return entry.type === 'SpreadElement' || entry.computed === true;
}

function collectIdentifiers(value: unknown, names: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value as Array<unknown>) {
      collectIdentifiers(item, names);
    }
    return;
  }
  if (value === null || typeof value !== 'object' || typeof (value as Node).type !== 'string') {
    return;
  }
  const node = value as Node;
  if (node.type === 'Identifier' && node.name !== undefined) {
    names.add(node.name);
  }
  for (const child of Object.values(node)) {
    collectIdentifiers(child, names);
  }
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

function nextLineStart(code: string, index: number): number {
  const newline = code.indexOf('\n', index);
  return newline === -1 ? code.length : newline + 1;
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

  /** The local name that `source` exports `name` under. */
  namedImport(source: string, name: string): string | undefined {
    return this.importSpecifiers(source).find(
      (specifier) =>
        specifier.type === 'ImportSpecifier' &&
        specifier.importKind !== 'type' &&
        specifier.imported?.name === name,
    )?.local?.name;
  }

  /**
   * Plan `import <clause> from "<source>"`, which declares `name`. Returns
   * false when the module already declares that name.
   */
  addImport(clause: string, name: string, source: string): boolean {
    const declared = new Set<string>();
    for (const statement of this.program.body ?? []) {
      const declaration = statement.type.startsWith('Export')
        ? (statement.declaration ?? statement)
        : statement;
      collectIdentifiers(declaration.id, declared);
      for (const specifier of declaration.specifiers ?? []) {
        collectIdentifiers(specifier.local, declared);
      }
      for (const declarator of declaration.declarations ?? []) {
        collectIdentifiers(declarator.id, declared);
      }
    }
    if (declared.has(name)) {
      this.conflict(`The name \`${name}\` is already in use.`);
      return false;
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
    const position = lastImport ? nextLineStart(code, lastImport.end) : this.headerEnd();
    const lines = this.newImports.map((statement) => `${statement}${eol}`).join('');
    const before = position > 0 && code[position - 1] !== '\n' ? eol : '';
    // Without earlier imports, keep a blank line between the new ones and the code.
    const rest = code.slice(position);
    const after = lastImport || rest === '' || /^\r?\n/.test(rest) ? '' : eol;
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
          /^\s*@ts-(?:no)?check\b|^\/\s*<reference\b/.test(comment.value),
      )
      .at(-1);
    if (pragma) {
      return nextLineStart(code, pragma.end);
    }
    return code.startsWith('#!') ? nextLineStart(code, 0) : 0;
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
  if (!imported || !call || !isCallTo(call, imported)) {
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

/** Add `voidPlugin()` to the `vite.plugins` array of a framework config. */
function addVitePlugin(edit: ConfigEdit, config: Node): void {
  const imported = edit.namedImport('void', 'voidPlugin');
  const name = imported ?? 'voidPlugin';
  const add = (container: Node, entry: string): void => {
    if (imported || edit.addImport('{ voidPlugin }', name, 'void')) {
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
  const present = (list.elements ?? []).some((element) =>
    isCallTo(element?.type === 'SpreadElement' ? element.argument : element, name),
  );
  if (!present) {
    add(list, `${name}()`);
  }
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
