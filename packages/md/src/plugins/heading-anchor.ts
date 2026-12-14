import type { MarkdownExit, PluginWithOptions, Token } from 'markdown-exit';
import anchor from 'markdown-it-anchor';
import type { Heading } from '../compile.ts';

export function headingAnchorPlugin(markdown: MarkdownExit): void {
  // Both parsers support the same plugin API, but markdown-it 15's private
  // Ruler fields prevent its plugin types from accepting markdown-exit.
  // oxlint-disable-next-line quality/no-chained-type-assertions -- markdown-exit implements the anchor plugin API despite distinct private parser fields.
  const plugin = anchor as unknown as PluginWithOptions<anchor.AnchorOptions>;
  markdown.use(plugin, {
    permalink: anchor.permalink.ariaHidden({ placement: 'before' }),
  });
}

export function extractHeadings(tokens: ReadonlyArray<Token>): ReadonlyArray<Heading> {
  const headings: Array<Heading> = [];
  for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex++) {
    const token = tokens[tokenIndex];
    if (token.type === 'heading_open') {
      const depth = Number(token.tag.slice(1));
      const slug = token.attrGet?.('id') ?? '';
      const inline = tokens[tokenIndex + 1];
      const text = (
        inline?.children
          ?.filter((child) => child.type === 'text' || child.type === 'code_inline')
          .map((child) => child.content)
          .join('') ?? ''
      ).trim();
      headings.push({ depth, slug, text });
    }
  }
  return headings;
}
