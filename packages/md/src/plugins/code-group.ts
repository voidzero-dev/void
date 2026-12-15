import type MarkdownExit from 'markdown-exit';
import type { Token } from 'markdown-exit';
import container from 'markdown-it-container';
import { extractLang } from './pre-wrapper.ts';

type MarkdownEnv = { codeGroups?: number; [key: string]: unknown };

/**
 * Shows the code block of the selected code group tab.
 * Markdown pages always load as full documents, so this classic inline script
 * runs once per page load and adds one delegated listener. The body must not
 * contain `<`, so neither island tag matching nor the HTML parser sees a tag in it.
 */
export const CODE_GROUP_SCRIPT: string =
  '<script>window.__voidMdCodeGroup||(window.__voidMdCodeGroup=1,document.addEventListener("change",e=>{' +
  'const i=e.target;' +
  'if(!(i instanceof Element&&i.matches(".code-group>.tabs>input")))return;' +
  'const g=i.parentElement.parentElement,' +
  'n=Array.prototype.indexOf.call(g.querySelectorAll(":scope>.tabs>input"),i);' +
  'g.querySelectorAll(":scope>.blocks>div[class*=\'language-\']")' +
  '.forEach((b,k)=>b.classList.toggle("active",k===n))}))</script>';

/** The `[title]` of a fence, else its language, else `txt`. */
function extractTitle(info: string): string {
  return /\[(.*)\]/.exec(info)?.[1] || extractLang(info) || 'txt';
}

/**
 * `::: code-group` container: shows its fenced code blocks as tabs, titled
 * with the `[title]` from each fence. Sets `env.codeGroups` so the page gets
 * {@link CODE_GROUP_SCRIPT}.
 * Ported from VitePress.
 */
export function codeGroupPlugin(md: MarkdownExit): void {
  md.use(container, 'code-group', {
    render(tokens: ReadonlyArray<Token>, idx: number, _options: unknown, env: MarkdownEnv) {
      const token = tokens[idx];
      if (token.nesting !== 1) {
        return `</div></div>\n`;
      }

      // Numbered per page, so prerendered HTML is stable between builds.
      const group = (env.codeGroups = (env.codeGroups ?? 0) + 1);
      let tabs = '';
      let tab = 0;
      for (let i = idx + 1; i < tokens.length; i++) {
        const child = tokens[i];
        if (child.type === 'container_code-group_close' && child.level === token.level) {
          break;
        }
        if (child.type !== 'fence' || child.level !== token.level + 1) {
          continue;
        }
        tab++;
        const id = `vmd-code-group-${group}-${tab}`;
        const title = md.utils.escapeHtml(extractTitle(child.info));
        // `autocomplete="off"` stops the browser from restoring another tab on
        // back navigation while the first block stays active.
        tabs +=
          `<input type="radio" name="vmd-code-group-${group}" id="${id}" autocomplete="off"` +
          `${tab === 1 ? ' checked' : ''}>` +
          `<label for="${id}" data-title="${title}">${title}</label>`;
        // Keep the visible block in sync with the checked radio, even for fences marked active.
        child.meta = { ...(child.meta as Record<string, unknown>), codeGroupActive: tab === 1 };
      }

      return `<div class="code-group"><div class="tabs">${tabs}</div><div class="blocks">\n`;
    },
  });
}
