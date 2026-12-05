import type { Page } from 'playwright';
import { expect, it } from 'vite-plus/test';

type ToolSummary = {
  name: string;
  description: string;
  inputSchema: unknown;
  annotations: unknown;
};

type ToolCall = { ok: true; result: unknown } | { ok: false; error: string };

type TestModelContext = {
  getTools(): Promise<Array<ToolSummary>>;
  executeTool(tool: ToolSummary, input: object): Promise<string>;
};

async function waitForToolNames(page: Page, expected: ReadonlyArray<string>, present = true) {
  await page.waitForFunction(
    async ({ expected, present }) => {
      const context = (document as unknown as { modelContext: TestModelContext }).modelContext;
      const names = new Set((await context.getTools()).map((tool) => tool.name));
      return expected.every((name) => names.has(name) === present);
    },
    { expected, present },
    { polling: 50 },
  );
}

function listTools(page: Page): Promise<Array<ToolSummary>> {
  return page.evaluate(async () => {
    const context = (document as unknown as { modelContext: TestModelContext }).modelContext;
    return (await context.getTools()).map(({ name, description, inputSchema, annotations }) => ({
      name,
      description,
      inputSchema,
      annotations,
    }));
  });
}

function callTool(page: Page, name: string, input: object = {}): Promise<ToolCall> {
  return page.evaluate(
    async ({ name, input }) => {
      const context = (document as unknown as { modelContext: TestModelContext }).modelContext;
      const tool = (await context.getTools()).find((candidate) => candidate.name === name);
      if (!tool) {
        return { ok: false as const, error: `Tool "${name}" is not registered.` };
      }
      const response = JSON.parse(await context.executeTool(tool, input)) as {
        content: Array<{ type: string; text?: string }>;
        isError?: boolean;
      };
      const text = response.content
        .map((item) => (item.type === 'text' ? (item.text ?? '') : ''))
        .join('');
      if (response.isError) {
        return { ok: false as const, error: text };
      }
      try {
        return { ok: true as const, result: JSON.parse(text) as unknown };
      } catch {
        return { ok: true as const, result: text };
      }
    },
    { name, input },
  );
}

/**
 * The users page of each Pages playground offers `add_user` (`useFormTool()`), `list_users`
 * (`useAgentTool()`) and the `navigate` tool from `voidWebMcp()`. Only Chromium has WebMCP.
 */
export function registerSharedWebMcpTests({
  getBase,
  newPage,
  waitForHydration,
}: {
  getBase: () => string;
  newPage: () => Promise<Page>;
  waitForHydration: (page: Page) => Promise<void>;
}): void {
  it('offers forms, components and pages as WebMCP tools', { concurrent: false }, async () => {
    const page = await newPage();
    const base = getBase();
    const id = crypto.randomUUID();
    const name = `Agent Erin ${id}`;
    try {
      await page.goto(base + '/users');
      await waitForHydration(page);
      const supported = await page.evaluate(() => 'modelContext' in document);
      if ((process.env.VOID_TEST_BROWSER ?? 'chromium') === 'chromium') {
        expect(supported).toBe(true);
      }
      if (!supported) {
        return;
      }
      await waitForToolNames(page, ['add_user', 'list_users', 'navigate']);

      const tools = await listTools(page);
      expect(tools.find((tool) => tool.name === 'add_user')).toMatchObject({
        inputSchema: {
          type: 'object',
          properties: { name: { type: 'string' }, email: { type: 'string' } },
        },
      });
      expect(tools.find((tool) => tool.name === 'navigate')).toMatchObject({
        annotations: { readOnlyHint: true },
      });
      const navigate = tools.find((tool) => tool.name === 'navigate');
      expect(JSON.stringify(navigate?.inputSchema)).toContain('/users/[id]');

      const listed = await callTool(page, 'list_users');
      expect(listed.ok && listed.result).toContainEqual({
        id: 1,
        name: 'Alice',
        email: 'alice@example.com',
      });

      const invalid = await callTool(page, 'add_user', { name: '', email: '' });
      expect(invalid.ok).toBe(false);
      expect(!invalid.ok && invalid.error).toContain('Name is required');
      await page.waitForFunction(() => document.body.textContent?.includes('Email is required'));

      const added = await callTool(page, 'add_user', { name, email: `erin-${id}@example.com` });
      expect(added).toEqual({ ok: true, result: { status: 'submitted', url: '/users' } });
      await page.waitForFunction((value) => document.body.textContent?.includes(value), name);
      expect(await page.textContent('body')).not.toContain('Name is required');

      const opened = await callTool(page, 'navigate', { path: '/users/1' });
      expect(opened.ok && opened.result).toMatchObject({ url: '/users/1' });
      expect(page.url()).toBe(base + '/users/1');
      await page.getByRole('heading', { name: 'Alice' }).waitFor();
      await waitForToolNames(page, ['add_user', 'list_users'], false);

      const outside = await callTool(page, 'navigate', { path: 'https://example.com/' });
      expect(outside.ok).toBe(false);
      expect(!outside.ok && outside.error).toContain('No page matches "https://example.com/"');
    } finally {
      await page.context().close();
    }
  });
}
