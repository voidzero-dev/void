type ScriptBlock = {
  source: string;
  offset: number;
  filename: string;
  /** A Svelte instance script: its exports declare component props, not module exports. */
  instance?: boolean;
};

const SCRIPT_ATTRIBUTE_RE = /([^\s"'=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

/** The extension that parses a script block: JSX needs `.tsx` or `.jsx`. */
function scriptExtension(attributes: string): string {
  for (const [, name, doubleQuoted, singleQuoted, bare] of attributes.matchAll(
    SCRIPT_ATTRIBUTE_RE,
  )) {
    const lang = doubleQuoted ?? singleQuoted ?? bare;
    if (name === 'lang' && (lang === 'tsx' || lang === 'jsx')) {
      return `.${lang}`;
    }
  }
  return '.ts';
}

/** `<script module>` (Svelte 5) or `<script context="module">` (Svelte 4). */
function isSvelteModuleScript(attributes: string): boolean {
  for (const [, name, doubleQuoted, singleQuoted, bare] of attributes.matchAll(
    SCRIPT_ATTRIBUTE_RE,
  )) {
    if (
      name === 'module' ||
      (name === 'context' && (doubleQuoted ?? singleQuoted ?? bare) === 'module')
    ) {
      return true;
    }
  }
  return false;
}

// Same leading-script rule as @void/md's extractScript: a markdown page may open
// with a <script> block, and its frontmatter starts right after that block.
export const MARKDOWN_SCRIPT_RE: RegExp = /^<script\b[^>]*>([\s\S]*?)<\/script>\s*\n?/;

/**
 * The whole JS/TS module, each `<script>` block of a Vue/Svelte SFC, or the
 * leading `<script>` block of a Markdown page, with its offset in the file.
 */
export function scriptBlocks(code: string, filename: string): Array<ScriptBlock> {
  if (filename.endsWith('.md')) {
    const match = MARKDOWN_SCRIPT_RE.exec(code);
    if (!match) {
      return [];
    }
    const source = match[1];
    return [
      { source, offset: match[0].indexOf(source), filename: filename.replace(/\.md$/, '.ts') },
    ];
  }
  if (!/\.(?:vue|svelte)$/.test(filename)) {
    return [{ source: code, offset: 0, filename }];
  }
  const svelte = filename.endsWith('.svelte');
  return [...code.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)].map((match) => {
    const source = match[2];
    const block: ScriptBlock = {
      source,
      offset: match.index + match[0].indexOf(source),
      filename: filename.replace(/\.(?:vue|svelte)$/, scriptExtension(match[1])),
    };
    if (svelte && !isSvelteModuleScript(match[1])) {
      block.instance = true;
    }
    return block;
  });
}
