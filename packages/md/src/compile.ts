import type MarkdownExit from 'markdown-exit';
import { createCodeHighlighter } from './highlight.ts';
import { createMarkdown } from './markdown.ts';
import { parseFrontmatter } from './metadata.ts';
import { CODE_GROUP_SCRIPT } from './plugins/code-group.ts';
import { extractHeadings } from './plugins/heading-anchor.ts';
import { CODE_COPY_SCRIPT } from './plugins/pre-wrapper.ts';

interface MarkdownRenderEnvironment {
  codeCopy?: boolean;
  codeGroups?: number;
}

export type Heading = Readonly<{
  depth: number;
  slug: string;
  text: string;
}>;

export type CompileResult = Readonly<{
  html: string;
  frontmatter: Record<string, unknown>;
  headings: ReadonlyArray<Heading>;
  title: string;
}>;

export type CompileOptions = Readonly<{
  /** Title of the code block copy button. Defaults to `Copy Code`. */
  copyLabel?: string;
  /** Code block color themes. Defaults to `github-light` and `github-dark`. */
  themes?: { light: string; dark: string };
  /** @deprecated Use `themes`. Removed in the next major version. */
  shiki?: {
    /** @deprecated Use the top-level `themes` option. Removed in the next major version. */
    themes?: { light: string; dark: string };
    /**
     * @deprecated Has no effect. Every supported code block language is
     * built in. Remove this option. Removed in the next major version.
     */
    langs?: ReadonlyArray<string>;
  };
}>;

let compilerPromise: Promise<MarkdownExit> | null = null;

async function getCompiler(options?: CompileOptions): Promise<MarkdownExit> {
  if (compilerPromise) {
    return compilerPromise;
  }
  compilerPromise = createCompiler(options);
  return compilerPromise;
}

async function createCompiler(options?: CompileOptions): Promise<MarkdownExit> {
  const highlight = await createCodeHighlighter(
    options?.themes ?? options?.shiki?.themes ?? { light: 'github-light', dark: 'github-dark' },
  );
  return createMarkdown({ highlight, copyLabel: options?.copyLabel });
}

export async function compile(source: string, options?: CompileOptions): Promise<CompileResult> {
  const { frontmatter, content } = parseFrontmatter(source);
  const compiler = await getCompiler(options);

  const env: MarkdownRenderEnvironment = {};
  const tokens = compiler.parse(content, env);
  const headings = extractHeadings(tokens);
  let html = await compiler.renderer.renderAsync(tokens, compiler.options, env);
  // At the end, after any island tag: the emitters drop the children of
  // paired island tags, which would also drop a script placed among them.
  if (env.codeCopy) {
    html += CODE_COPY_SCRIPT;
  }
  if (env.codeGroups) {
    html += CODE_GROUP_SCRIPT;
  }

  const title =
    (frontmatter.title as string) ?? headings.find((heading) => heading.depth === 1)?.text ?? '';

  return { html, frontmatter, headings, title };
}
