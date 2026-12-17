import matter from 'gray-matter';
import type MarkdownExit from 'markdown-exit';
import type { Heading } from './compile.ts';
import { createMarkdown } from './markdown.ts';
import { extractHeadings } from './plugins/heading-anchor.ts';

let metadataCompiler: MarkdownExit | null = null;

export type MetadataResult = Readonly<{
  frontmatter: Record<string, unknown>;
  headings: ReadonlyArray<Heading>;
  title: string;
}>;

type FrontmatterDocument = Readonly<{
  frontmatter: Record<string, unknown>;
  content: string;
}>;

export function parseFrontmatter(source: string): FrontmatterDocument {
  try {
    // Passing options skips gray-matter's cache. It stores a source before parsing it,
    // so without them a second read of invalid frontmatter returns empty data and
    // leaves the fences in the content instead of throwing again.
    const { data: frontmatter, content } = matter(source, {});
    return { frontmatter, content };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid frontmatter: ${message}`, { cause: error });
  }
}

export function extractMetadata(source: string): MetadataResult {
  const { frontmatter, content } = parseFrontmatter(source);
  metadataCompiler ??= createMarkdown();

  const env: Record<string, unknown> = {};
  const tokens = metadataCompiler.parse(content, env);
  const headings = extractHeadings(tokens);

  const title =
    (frontmatter.title as string) ?? headings.find((heading) => heading.depth === 1)?.text ?? '';

  return { frontmatter, headings, title };
}
