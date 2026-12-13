import MarkdownExit from 'markdown-exit';
import { describe, expect, it } from 'vite-plus/test';
import { compile } from '../../src/compile.ts';
import { CODE_GROUP_SCRIPT } from '../../src/plugins/code-group.ts';
import { CODE_COPY_SCRIPT, preWrapperPlugin } from '../../src/plugins/pre-wrapper.ts';

interface ClipboardWrite {
  then(onFulfilled: () => void, onRejected: () => void): void;
}

/** Runs the copy script, then clicks a copy button whose code block has these lines. */
function clickCopy(lines: Array<string>, writeText: (text: string) => ClipboardWrite): void {
  class FakeElement {}
  const button = Object.assign(new FakeElement(), {
    closest: () => button,
    classList: { add() {}, remove() {} },
    parentElement: {
      querySelector: () => ({
        querySelectorAll: () => lines.map((textContent) => ({ textContent })),
      }),
    },
  });
  let onClick: ((event: { target: unknown }) => void) | undefined;
  const body = CODE_COPY_SCRIPT.slice('<script>'.length, -'</script>'.length);
  // oxlint-disable-next-line typescript/no-unsafe-call -- Execute the generated fixture with its test bindings.
  new Function('window', 'document', 'navigator', 'Element', 'setTimeout', body)(
    {},
    {
      addEventListener: (_type: string, listener: typeof onClick) => {
        onClick = listener;
      },
    },
    { clipboard: { writeText } },
    FakeElement,
    () => {},
  );
  onClick!({ target: button });
}

describe('plugins', () => {
  describe('pre-wrapper', () => {
    it('wraps code blocks with language label and copy button', { timeout: 30_000 }, async () => {
      const result = await compile('```js\nconst x = 1;\n```');
      expect(result.html).toContain('class="language-js');
      expect(result.html).toContain('class="copy"');
      expect(result.html).toContain('class="lang"');
    });

    it('uses Copy Code as the default copy button title', async () => {
      const result = await compile('```js\nconst x = 1;\n```');
      expect(result.html).toContain('<button title="Copy Code" class="copy"></button>');
    });

    it('uses the copyLabel option as the copy button title, escaped', async () => {
      const md = new MarkdownExit({ html: true });
      md.use(preWrapperPlugin, { copyLabel: 'نسخ "الكود"' });
      const html = await md.renderAsync('```js\nconst x = 1;\n```');
      expect(html).toContain('<button title="نسخ &quot;الكود&quot;" class="copy"></button>');
    });

    it('adds one copy script per page with code blocks', async () => {
      const result = await compile('```js\nconst x = 1;\n```\n\n```sh\nnpm i\n```');
      expect(result.html.match(/<script>/g)).toHaveLength(1);
      expect(result.html).toMatch(/navigator\.clipboard\.writeText[\s\S]*<\/script>$/);

      const prose = await compile('# Title');
      expect(prose.html).not.toContain('<script');
    });

    it('copy script drops the empty last line of the code block', () => {
      const copied: Array<string> = [];
      clickCopy(['const x = 1;', '', 'const y = 2;', ''], (text) => {
        copied.push(text);
        return Promise.resolve();
      });
      expect(copied).toEqual(['const x = 1;\n\nconst y = 2;']);
    });

    it('copy script handles a rejected clipboard write', () => {
      const rejectionHandlers: Array<unknown> = [];
      const write = {
        then: (_onFulfilled: unknown, onRejected?: unknown) => {
          rejectionHandlers.push(onRejected);
          return write;
        },
        catch: (onRejected: unknown) => {
          rejectionHandlers.push(onRejected);
          return write;
        },
      };
      clickCopy(['x', ''], () => write);
      expect(rejectionHandlers.some((handler) => typeof handler === 'function')).toBe(true);
    });
  });

  describe('containers', () => {
    it('renders :::tip container', async () => {
      const result = await compile(':::tip\nThis is a tip.\n:::');
      expect(result.html).toContain('custom-block');
      expect(result.html).toContain('tip');
      expect(result.html).toContain('TIP');
      expect(result.html).toContain('This is a tip.');
    });

    it('renders :::warning container with custom title', async () => {
      const result = await compile(":::warning Be Careful\nDon't do this.\n:::");
      expect(result.html).toContain('warning');
      expect(result.html).toContain('Be Careful');
    });

    it('renders :::details as collapsible', async () => {
      const result = await compile(':::details Click Me\nHidden content.\n:::');
      expect(result.html).toContain('<details');
      expect(result.html).toContain('<summary>');
      expect(result.html).toContain('Click Me');
    });
  });

  describe('code-group', () => {
    const npmAndPnpm =
      '::: code-group\n\n```sh [npm]\nnpm i\n```\n\n```sh [pnpm]\npnpm add\n```\n\n:::';

    it('renders a tab per code block and shows the first block', async () => {
      const { html } = await compile(npmAndPnpm);
      expect(html).toContain(
        '<div class="code-group"><div class="tabs">' +
          '<input type="radio" name="vmd-code-group-1" id="vmd-code-group-1-1" autocomplete="off" checked>' +
          '<label for="vmd-code-group-1-1" data-title="npm">npm</label>' +
          '<input type="radio" name="vmd-code-group-1" id="vmd-code-group-1-2" autocomplete="off">' +
          '<label for="vmd-code-group-1-2" data-title="pnpm">pnpm</label>' +
          '</div><div class="blocks">',
      );
      expect(html.match(/<div class="language-sh active">/g)).toHaveLength(1);
      expect(html.match(/<div class="language-sh">/g)).toHaveLength(1);
      expect(html.indexOf('<div class="language-sh active">')).toBeLessThan(
        html.indexOf('<div class="language-sh">'),
      );
      expect(html).not.toContain('[npm]');
    });

    it('titles a tab with the language, or txt, when the block has no title', async () => {
      const { html } = await compile(
        '::: code-group\n```ts\nconst a = 1;\n```\n```\nplain\n```\n:::',
      );
      expect(html).toContain('data-title="ts">ts</label>');
      expect(html).toContain('data-title="txt">txt</label>');
    });

    it('escapes tab titles', async () => {
      const { html } = await compile('::: code-group\n```ts [<Counter /> & "x"]\nx\n```\n:::');
      expect(html).toContain(
        'data-title="&lt;Counter /&gt; &amp; &quot;x&quot;">&lt;Counter /&gt; &amp; &quot;x&quot;</label>',
      );
    });

    it('numbers groups per page, so the output is stable', async () => {
      const source = `${npmAndPnpm}\n\n:::code-group\n\`\`\`ts [a.ts]\na\n\`\`\`\n:::`;
      const first = await compile(source);
      expect(first.html).toContain('id="vmd-code-group-1-2"');
      expect(first.html).toContain('name="vmd-code-group-2" id="vmd-code-group-2-1"');
      expect((await compile(source)).html).toBe(first.html);
    });

    it('keeps line highlighting and line numbers in tabs', async () => {
      const { html } = await compile(
        '::: code-group\n```ts [a.ts] :line-numbers {1}\nconst a = 1;\nconst b = 2;\n```\n:::',
      );
      expect(html).toContain('class="language-ts active line-numbers-mode"');
      expect(html).toContain('highlighted');
      expect(html).toContain('line-numbers-wrapper');
    });

    it('leaves code blocks outside a group alone', async () => {
      const { html } = await compile('```sh [npm]\nnpm i\n```');
      expect(html).toContain('<div class="language-sh">');
      expect(html).not.toContain('code-group');
    });

    it('adds one tab script per page with code groups', async () => {
      const { html } = await compile(`${npmAndPnpm}\n\n${npmAndPnpm}`);
      expect(html.match(/__voidMdCodeGroup/g)).toHaveLength(2);
      expect(html.endsWith(CODE_GROUP_SCRIPT)).toBe(true);
      expect(CODE_GROUP_SCRIPT.slice('<script>'.length, -'</script>'.length)).not.toContain('<');

      const plain = await compile('```sh\nnpm i\n```');
      expect(plain.html).not.toContain('__voidMdCodeGroup');
    });

    it('tab script shows the block of the selected tab', () => {
      class FakeElement {
        matches = (selector: string) => selector === '.code-group>.tabs>input';
        parentElement: unknown;
      }
      const classes = (active: boolean) => {
        const set = new Set(active ? ['active'] : []);
        return {
          has: (name: string) => set.has(name),
          toggle: (name: string, force: boolean) => void (force ? set.add(name) : set.delete(name)),
        };
      };
      const blocks = [{ classList: classes(true) }, { classList: classes(false) }];
      const inputs = [new FakeElement(), new FakeElement()];
      const group = {
        querySelectorAll: (selector: string) => (selector.includes('.tabs') ? inputs : blocks),
      };
      for (const input of inputs) {
        input.parentElement = { parentElement: group };
      }
      let onChange: ((event: { target: unknown }) => void) | undefined;
      const body = CODE_GROUP_SCRIPT.slice('<script>'.length, -'</script>'.length);
      // oxlint-disable-next-line typescript/no-unsafe-call -- Execute the generated fixture with its test bindings.
      new Function('window', 'document', 'Element', body)(
        {},
        {
          addEventListener: (_type: string, listener: typeof onChange) => {
            onChange = listener;
          },
        },
        FakeElement,
      );

      onChange!({ target: inputs[1] });
      expect(blocks.map((block) => block.classList.has('active'))).toEqual([false, true]);
      onChange!({ target: {} });
      expect(blocks.map((block) => block.classList.has('active'))).toEqual([false, true]);
    });
  });

  describe('github-alerts', () => {
    it('renders > [!NOTE] alert', async () => {
      const result = await compile('> [!NOTE]\n> This is a note.');
      expect(result.html).toContain('github-alert');
      expect(result.html).toContain('note');
      expect(result.html).toContain('NOTE');
      expect(result.html).toContain('This is a note.');
    });

    it('renders > [!WARNING] alert', async () => {
      const result = await compile('> [!WARNING]\n> Careful here.');
      expect(result.html).toContain('warning');
      expect(result.html).toContain('WARNING');
    });
  });

  describe('task-lists', () => {
    it('renders checkboxes for task list items', async () => {
      const result = await compile('- [ ] todo\n- [x] done\n- [X] also done\n- plain');
      expect(result.html).toContain('<ul class="contains-task-list">');
      expect(result.html).toContain(
        '<li class="task-list-item"><input class="task-list-item-checkbox" type="checkbox" disabled> todo</li>',
      );
      expect(result.html).toContain(
        '<li class="task-list-item"><input class="task-list-item-checkbox" type="checkbox" disabled checked> done</li>',
      );
      expect(result.html).toContain(
        '<input class="task-list-item-checkbox" type="checkbox" disabled checked> also done',
      );
      expect(result.html).toContain('<li>plain</li>');
      expect(result.html).not.toContain('[ ]');
      expect(result.html).not.toContain('[x]');
    });

    it('handles loose, nested and ordered task lists', async () => {
      const loose = await compile('- [ ] one\n\n- [x] two');
      expect(loose.html).toContain('contains-task-list');
      expect(loose.html).toContain('<p><input class="task-list-item-checkbox"');

      const nested = await compile('- [ ] parent\n  - [x] child');
      expect(nested.html.match(/contains-task-list/g)).toHaveLength(2);
      expect(nested.html.match(/task-list-item-checkbox/g)).toHaveLength(2);

      const ordered = await compile('1. [x] first');
      expect(ordered.html).toContain('<ol class="contains-task-list">');
    });

    it.each([
      ['**bold**', '<strong>bold</strong>'],
      ['*emphasis*', '<em>emphasis</em>'],
      ['`code`', '<code>code</code>'],
      ['[link](./guide.md)', '<a href="./guide">link</a>'],
      ['<span>HTML</span>', '<span>HTML</span>'],
    ])('recognizes task labels starting with %s', async (label, html) => {
      const result = await compile(`- [ ] ${label}\n- [x] ${label}`);
      expect(result.html.match(/task-list-item-checkbox/g)).toHaveLength(2);
      expect(result.html).toContain(`disabled> ${html}`);
      expect(result.html).toContain(`disabled checked> ${html}`);
      expect(result.html).not.toMatch(/\[[ x]\]/);
    });

    it('leaves text that only looks like a task alone', async () => {
      const result = await compile(
        '- [ ]\n- [x]no space\n- a [ ] b\n- \\[ ] escaped\n\n[ ] not a list',
      );
      expect(result.html).not.toContain('task-list-item');
      expect(result.html).not.toContain('contains-task-list');
      expect(result.html).toContain('[x]no space');
      expect(result.html).toContain('a [ ] b');
    });
  });

  describe('link', () => {
    it('adds target=_blank to external links', async () => {
      const result = await compile('[Google](https://google.com)');
      expect(result.html).toContain('target="_blank"');
      expect(result.html).toContain('rel="noreferrer"');
    });

    it('normalizes .md links', async () => {
      const result = await compile('[Guide](./guide.md)');
      expect(result.html).toContain('./guide');
      expect(result.html).not.toContain('.md');
    });
  });

  describe('image', () => {
    it('adds loading=lazy to images', async () => {
      const result = await compile('![alt](./img.png)');
      expect(result.html).toContain('loading="lazy"');
    });
  });

  describe('line-numbers', () => {
    it('adds line numbers when :line-numbers is specified', async () => {
      const result = await compile('```js :line-numbers\nconst x = 1;\nconst y = 2;\n```');
      expect(result.html).toContain('line-numbers-wrapper');
      expect(result.html).toContain('line-numbers-mode');
    });
  });

  describe('emoji', () => {
    it('converts emoji shortcodes', async () => {
      const result = await compile(':tada: :heart:');
      expect(result.html).toContain('\u{1F389}');
      expect(result.html).toContain('\u{2764}');
    });
  });

  describe('toc', () => {
    it('renders [[toc]] directive', async () => {
      const result = await compile('[[toc]]\n\n## First\n\n## Second\n\n### Third');
      expect(result.html).toContain('table-of-contents');
      expect(result.html).toContain('First');
      expect(result.html).toContain('Second');
      expect(result.html).toContain('Third');
    });
  });
});
