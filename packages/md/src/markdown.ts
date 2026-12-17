import MarkdownExit from 'markdown-exit';
import type { RuleCore, Token } from 'markdown-exit';
import attrs from 'markdown-it-attrs';
import { full as emoji } from 'markdown-it-emoji';
import footnote from 'markdown-it-footnote';
import type { CodeHighlighter } from './highlight.ts';
import { codeGroupPlugin } from './plugins/code-group.ts';
import { containerPlugin } from './plugins/containers.ts';
import { gitHubAlertsPlugin } from './plugins/github-alerts.ts';
import { headingAnchorPlugin } from './plugins/heading-anchor.ts';
import { imagePlugin } from './plugins/image.ts';
import { lineNumberPlugin } from './plugins/line-numbers.ts';
import { linkPlugin } from './plugins/link.ts';
import { preWrapperPlugin } from './plugins/pre-wrapper.ts';
import { taskListPlugin } from './plugins/task-lists.ts';
import { tocPlugin } from './plugins/toc.ts';

export type MarkdownSetup = Readonly<{
  /** Renders code blocks. Metadata extraction only parses, so it leaves this out. */
  highlight?: CodeHighlighter;
  copyLabel?: string;
}>;

// Save the raw fence info (e.g. `ts {1,3-5}`) before `markdown-it-attrs` strips the
// `{…}`, so the highlighter still gets the line ranges.
const stashFenceInfo: RuleCore = (state) => {
  for (const token of state.tokens) {
    if (token.type === 'fence') {
      token.meta = { ...(token.meta as Record<string, unknown> | undefined), rawInfo: token.info };
    }
  }
};

/**
 * Builds the Markdown parser for both page compilation and metadata extraction.
 * Sharing one plugin setup keeps metadata heading slugs equal to the anchor ids
 * rendered on the page, so `@void/md/pages` links resolve.
 */
export function createMarkdown(setup: MarkdownSetup = {}): MarkdownExit {
  const markdown = new MarkdownExit({ html: true, linkify: true });

  const { highlight } = setup;
  if (highlight) {
    markdown.renderer.rules.fence = (tokens: ReadonlyArray<Token>, tokenIndex: number) => {
      const token = tokens[tokenIndex];
      const lang = token.info ? token.info.split(/\s+/g)[0] : 'text';
      // `markdown-it-attrs` strips `{1,3-5}` line-highlight ranges from
      // `token.info`; `stash_fence_info` keeps the original so the highlighter
      // still sees them.
      const rawInfo = (token.meta as { rawInfo?: string } | null)?.rawInfo ?? token.info;
      return highlight(token.content, lang, rawInfo);
    };
  }

  // Code block wrapping (must come after the fence rule, before line-numbers)
  markdown.use(preWrapperPlugin, { copyLabel: setup.copyLabel });

  markdown.use(containerPlugin);
  markdown.use(codeGroupPlugin);
  markdown.use(imagePlugin, { lazyLoading: true });
  markdown.use(linkPlugin);
  markdown.use(lineNumberPlugin);
  markdown.use(gitHubAlertsPlugin);
  markdown.core.ruler.after('block', 'stash_fence_info', stashFenceInfo);

  markdown.use(attrs);
  markdown.use(emoji);

  // After emoji and before anchor, so footnote markers are not treated as
  // heading-anchor targets.
  markdown.use(footnote);

  markdown.use(taskListPlugin);

  markdown.use(headingAnchorPlugin);

  markdown.use(tocPlugin);

  return markdown;
}
