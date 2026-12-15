import type MarkdownExit from 'markdown-exit';
import container from 'markdown-it-container';
import { extractLang } from './pre-wrapper.ts';

/** The `[title]` of a fence, else its language, else `txt`. */
function extractTitle(info: string): string {
  return /\[(.*)\]/.exec(info)?.[1] || extractLang(info) || 'txt';
}

/** Put each radio and label directly before its fence so CSS can select the checked panel. */
export function codeGroupPlugin(md: MarkdownExit): void {
  md.use(container, 'code-group');
  md.core.ruler.push('code_group_tabs', (state) => {
    if (!state.tokens.some((token) => token.type === 'container_code-group_open')) {
      return;
    }

    let count = 0;
    // Key by child level so only direct fences become tabs, including in nested groups.
    const groups = new Map<number, { name: string; tabs: number }>();
    state.tokens = state.tokens.flatMap((token) => {
      if (token.type === 'container_code-group_open') {
        groups.set(token.level + 1, { name: `vmd-code-group-${++count}`, tabs: 0 });
      } else if (token.type === 'container_code-group_close') {
        groups.delete(token.level + 1);
      }
      const group = groups.get(token.level);
      if (token.type !== 'fence' || !group) {
        return token;
      }

      const id = `${group.name}-${++group.tabs}`;
      const title = md.utils.escapeHtml(extractTitle(token.info));
      const tab = new state.Token('html_block', '', 0);
      tab.level = token.level;
      tab.content =
        `<input type="radio" name="${group.name}" id="${id}"${group.tabs === 1 ? ' checked' : ''}>` +
        `<label for="${id}" data-title="${title}">${title}</label>`;
      return [tab, token];
    });
  });
}
