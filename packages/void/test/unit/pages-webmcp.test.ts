import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import { z } from 'zod';
import { VoidActionError } from '../../src/pages/action-result.ts';
import type { FormSubmitResult } from '../../src/pages/form-presentation.ts';
import type { PageDefinition } from '../../src/pages/types.ts';
import { generateWebMcpClientCode, navigateToolPages } from '../../src/pages/webmcp-codegen.ts';
import {
  createFormAgentTool,
  defineAgentTool,
  isWebMcpSupported,
  registerAgentTool,
  registerNavigateTool,
} from '../../src/pages/webmcp.ts';
import type { AgentToolResult, FormToolHost } from '../../src/pages/webmcp.ts';

type RegisteredTool = {
  name: string;
  title?: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, boolean>;
  execute(input: unknown, options: { signal: AbortSignal }): Promise<AgentToolResult>;
};

let tools: Map<string, RegisteredTool>;
let registerTool: ReturnType<typeof vi.fn>;

function stubModelContext() {
  tools = new Map();
  registerTool = vi.fn((tool: RegisteredTool, { signal }: { signal: AbortSignal }) => {
    if (tools.has(tool.name)) {
      throw new DOMException(`Duplicate tool name "${tool.name}"`, 'InvalidStateError');
    }
    tools.set(tool.name, tool);
    signal.addEventListener('abort', () => tools.delete(tool.name), { once: true });
    return Promise.resolve();
  });
  vi.stubGlobal('document', { modelContext: { registerTool }, title: 'Page' });
  vi.stubGlobal('window', { location: { pathname: '/', search: '' } });
  vi.stubGlobal('location', { origin: 'https://app.test' });
}

function tool(name: string): RegisteredTool {
  const registered = tools.get(name);
  if (!registered) {
    throw new Error(`Tool "${name}" is not registered.`);
  }
  return registered;
}

function call(name: string, input: unknown = {}) {
  return tool(name).execute(input, { signal: new AbortController().signal });
}

function ok(text: unknown): AgentToolResult {
  return { content: [{ type: 'text', text: text as string }] };
}

function failed(text: unknown): AgentToolResult {
  return { content: [{ type: 'text', text: text as string }], isError: true };
}

async function flush() {
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('registerAgentTool', () => {
  it('does nothing in browsers without WebMCP', () => {
    vi.stubGlobal('document', {});
    expect(isWebMcpSupported()).toBe(false);
    const unregister = registerAgentTool({ name: 'noop', description: 'x', execute: () => 1 });
    expect(() => unregister()).not.toThrow();
  });

  it('rejects names that WebMCP does not accept', () => {
    expect(() =>
      defineAgentTool({ name: 'add to cart', description: 'x', execute: () => 1 }),
    ).toThrow(/Invalid agent tool name "add to cart"/);
  });

  describe('with WebMCP', () => {
    beforeEach(stubModelContext);

    it('registers the tool until it is removed', async () => {
      const unregister = registerAgentTool({
        name: 'greet',
        title: 'Greet',
        description: 'Say hello.',
        annotations: { readOnlyHint: true },
        execute: () => 'Hello',
      });
      await flush();
      expect(tool('greet')).toMatchObject({
        title: 'Greet',
        description: 'Say hello.',
        annotations: { readOnlyHint: true },
      });
      await expect(call('greet')).resolves.toEqual(ok('Hello'));
      unregister();
      expect(tools.has('greet')).toBe(false);
    });

    it('describes and validates the input with a Standard JSON Schema', async () => {
      const execute = vi.fn(({ query }: { query: string }) => [query]);
      registerAgentTool(
        defineAgentTool({
          name: 'search',
          description: 'Find products.',
          input: z.object({ query: z.string().min(2) }),
          execute,
        }),
      );
      await flush();
      expect(tool('search').inputSchema).not.toHaveProperty('$schema');
      expect(tool('search').inputSchema).toMatchObject({
        type: 'object',
        properties: { query: { type: 'string', minLength: 2 } },
        required: ['query'],
      });
      await expect(call('search', { query: 'tea' })).resolves.toEqual(ok('["tea"]'));
      await expect(call('search', { query: 'x' })).resolves.toEqual(
        failed(expect.stringMatching(/^The input is invalid\. query: /)),
      );
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it('prefers an explicit inputSchema and passes the abort signal', async () => {
      const controller = new AbortController();
      registerAgentTool({
        name: 'echo',
        description: 'Echo.',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        execute: (input, { signal }) => ({ input, aborted: signal.aborted }),
      });
      await flush();
      expect(tool('echo').inputSchema).toEqual({
        type: 'object',
        properties: { text: { type: 'string' } },
      });
      controller.abort();
      await expect(
        tool('echo').execute({ text: 'hi' }, { signal: controller.signal }),
      ).resolves.toEqual(ok('{"input":{"text":"hi"},"aborted":true}'));
    });

    it('rejects calls while disabled and reports a void result as done', async () => {
      let enabled = false;
      registerAgentTool({
        name: 'toggle',
        description: 'Toggle.',
        enabled: () => enabled,
        execute: () => undefined,
      });
      await flush();
      await expect(call('toggle')).resolves.toEqual(
        failed('The tool "toggle" is not available right now.'),
      );
      enabled = true;
      await expect(call('toggle')).resolves.toEqual(ok('Done.'));
    });

    it('offers the newest tool with a shared name and restores the older one', async () => {
      const removeFirst = registerAgentTool({ name: 'cart', description: 'A', execute: () => 'a' });
      const removeSecond = registerAgentTool({
        name: 'cart',
        description: 'B',
        execute: () => 'b',
      });
      await flush();
      await expect(call('cart')).resolves.toEqual(ok('b'));
      removeSecond();
      await flush();
      await expect(call('cart')).resolves.toEqual(ok('a'));
      removeSecond();
      removeFirst();
      expect(tools.has('cart')).toBe(false);
      expect(registerTool).toHaveBeenCalledTimes(3);
    });

    it('keeps the newest tool when an older one is removed first', async () => {
      const removeFirst = registerAgentTool({ name: 'cart', description: 'A', execute: () => 'a' });
      registerAgentTool({ name: 'cart', description: 'B', execute: () => 'b' });
      removeFirst();
      await flush();
      await expect(call('cart')).resolves.toEqual(ok('b'));
      expect(registerTool).toHaveBeenCalledTimes(2);
    });

    it('sends an MCP result as it is and keeps aborts as rejections', async () => {
      const result: AgentToolResult = { content: [{ type: 'text', text: 'raw' }] };
      const abort = new AbortController();
      registerAgentTool({ name: 'raw', description: 'x', execute: () => result });
      registerAgentTool({
        name: 'slow',
        description: 'x',
        execute: (_input, { signal }) => {
          abort.abort();
          signal.throwIfAborted();
        },
      });
      registerAgentTool({
        name: 'thrower',
        description: 'x',
        execute: () => {
          throw new Error('Out of stock');
        },
      });
      await flush();
      await expect(call('raw')).resolves.toBe(result);
      await expect(call('thrower')).resolves.toEqual(failed('Out of stock'));
      await expect(tool('slow').execute({}, { signal: abort.signal })).rejects.toThrow();
    });

    it('logs a registration the browser rejects', async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      registerTool.mockImplementationOnce(() => Promise.reject(new Error('Not allowed')));
      registerAgentTool({ name: 'blocked', description: 'x', execute: () => 1 });
      await flush();
      expect(error).toHaveBeenCalledWith(
        '[void] Could not register the agent tool "blocked".',
        expect.any(Error),
      );
    });
  });
});

function formHost(
  values: Record<string, unknown>,
  outcome: FormSubmitResult = { status: 'success' },
): FormToolHost & { submitted: Array<string> } {
  const submitted: Array<string> = [];
  return {
    submitted,
    isPending: () => false,
    values: () => ({ ...values }),
    fill(next) {
      Object.assign(values, next);
    },
    submit(method) {
      submitted.push(method);
      return Promise.resolve(outcome);
    },
  };
}

function runFormTool(
  formTool: ReturnType<typeof createFormAgentTool>,
  input: Record<string, unknown>,
) {
  return formTool.execute(input, { signal: new AbortController().signal });
}

describe('createFormAgentTool', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { location: { pathname: '/notes/1', search: '?tab=all' } });
  });

  it('infers the input from the defaults, leaving out files', () => {
    const formTool = createFormAgentTool(
      { name: 'create_note', description: 'Create a note.' },
      { title: '', stars: 0, pinned: false, tags: ['a'], meta: {}, cover: new Blob([]) },
      formHost({}),
    );
    expect(formTool.inputSchema).toEqual({
      type: 'object',
      properties: {
        title: { type: 'string' },
        stars: { type: 'number' },
        pinned: { type: 'boolean' },
        tags: { type: 'array', items: { type: 'string' } },
        meta: { type: 'object' },
      },
      additionalProperties: false,
    });
  });

  it('uses the JSON Schema of `input` when it has one', () => {
    const formTool = createFormAgentTool(
      { name: 'create_note', description: 'x', input: z.object({ title: z.string() }) },
      { title: '' },
      formHost({}),
    );
    expect(formTool.inputSchema).toMatchObject({ required: ['title'] });
  });

  it('fills in and submits the form, then reports the current page', async () => {
    const values: Record<string, unknown> = { title: '', body: 'kept' };
    const host = formHost(values);
    const formTool = createFormAgentTool(
      { name: 'update_note', description: 'x', method: 'put' },
      { title: '', body: '' },
      host,
    );
    await expect(runFormTool(formTool, { title: 'Hello' })).resolves.toEqual({
      status: 'submitted',
      url: '/notes/1?tab=all',
    });
    expect(values).toEqual({ title: 'Hello', body: 'kept' });
    expect(host.submitted).toEqual(['put']);
  });

  it('only fills in the form when the user must confirm', async () => {
    const values: Record<string, unknown> = { title: '' };
    const host = formHost(values);
    const formTool = createFormAgentTool(
      { name: 'create_note', description: 'x', confirm: true },
      { title: '' },
      host,
    );
    await expect(runFormTool(formTool, { title: 'Draft' })).resolves.toMatchObject({
      status: 'requires_user_action',
    });
    expect(values.title).toBe('Draft');
    expect(host.submitted).toEqual([]);
  });

  it('rejects fields the form does not have, before filling anything in', async () => {
    const values: Record<string, unknown> = { title: '' };
    const formTool = createFormAgentTool(
      { name: 'f', description: 'x' },
      { title: '' },
      formHost(values),
    );
    await expect(runFormTool(formTool, { title: 'a', role: 'admin' })).rejects.toThrow(
      'The form has no field "role". Its fields are: title.',
    );
    expect(values.title).toBe('');
  });

  it('validates the filled-in values with `input`', async () => {
    const values: Record<string, unknown> = { email: 'a@b.co', message: '' };
    const formTool = createFormAgentTool(
      {
        name: 'contact',
        description: 'x',
        input: z.object({ email: z.email(), message: z.string().min(5) }),
      },
      { email: '', message: '' },
      formHost(values),
    );
    await expect(runFormTool(formTool, { message: 'Hi' })).rejects.toThrow(
      /^The input is invalid\. message: /,
    );
    expect(values.message).toBe('');
  });

  it('reports validation errors, action errors and cancelled submissions', async () => {
    const options = { name: 'f', description: 'x' };
    await expect(
      runFormTool(
        createFormAgentTool(
          options,
          { title: '' },
          formHost({}, { status: 'invalid', errors: { title: 'Required', slug: 'Taken' } }),
        ),
        {},
      ),
    ).rejects.toThrow('The form was not submitted. title: Required; slug: Taken');
    await expect(
      runFormTool(
        createFormAgentTool(
          options,
          {},
          formHost(
            {},
            {
              status: 'error',
              error: new VoidActionError({
                body: null,
                status: 409,
                statusText: 'Conflict',
                url: '/',
              }),
            },
          ),
        ),
        {},
      ),
    ).rejects.toThrow('Action failed with 409 Conflict');
    await expect(
      runFormTool(createFormAgentTool(options, {}, formHost({}, { status: 'cancelled' })), {}),
    ).rejects.toThrow('The submission was cancelled.');
  });

  it('rejects a call while the form is submitting', async () => {
    const host = { ...formHost({}), isPending: () => true };
    await expect(
      runFormTool(createFormAgentTool({ name: 'f', description: 'x' }, {}, host), {}),
    ).rejects.toThrow('The form is already being submitted.');
  });
});

describe('registerNavigateTool', () => {
  beforeEach(stubModelContext);

  it('opens a page that matches a route', async () => {
    const visit = vi.fn((url: string) => {
      window.location.pathname = url.split('?')[0] ?? url;
      return Promise.resolve({});
    });
    const matchRoute = (path: string) =>
      path === '/' ? 'index' : /^\/users\/[^/]+$/.test(path) ? 'users/[id]' : null;
    registerNavigateTool({ visit }, matchRoute, [
      { path: '/', title: 'Home' },
      { path: '/users/[id]' },
    ]);
    await flush();
    expect(tool('navigate')).toMatchObject({
      annotations: { readOnlyHint: true },
      inputSchema: {
        properties: {
          path: { description: expect.stringContaining('Pages: / (Home), /users/[id]') },
        },
        required: ['path'],
      },
    });
    await expect(call('navigate', { path: '/users/42?tab=posts' })).resolves.toEqual(
      ok('{"url":"/users/42","title":"Page"}'),
    );
    expect(visit).toHaveBeenCalledWith('/users/42?tab=posts');

    for (const path of ['/missing', '//evil.test/', 'https://evil.test/', 42]) {
      await expect(call('navigate', { path })).resolves.toEqual(
        failed(expect.stringMatching(/^No page matches/)),
      );
    }
    expect(visit).toHaveBeenCalledTimes(1);
  });
});

describe('WebMCP client code', () => {
  const page = (pattern: string, metadata?: PageDefinition['metadata']) =>
    ({ pattern, metadata }) as PageDefinition;

  it('lists pages in page-file route syntax', () => {
    expect(
      navigateToolPages({
        pages: [
          page('/', { title: 'Home' }),
          page('/users/:id'),
          page('/docs/:slug{.+}'),
          page('/files/*'),
          page('/users/:id'),
        ],
        layouts: [],
        namedLayouts: [],
      }),
    ).toEqual([
      { path: '/', title: 'Home' },
      { path: '/users/[id]' },
      { path: '/docs/[...slug]' },
      { path: '/files/[...path]' },
    ]);
  });

  it('registers the navigate tool only when it is enabled', () => {
    const scan = { pages: [page('/')], layouts: [], namedLayouts: [] };
    expect(generateWebMcpClientCode(scan, undefined)).toBe('');
    expect(generateWebMcpClientCode(scan, { navigate: false })).toBe('');
    expect(generateWebMcpClientCode(scan, { navigate: true })).toContain(
      '__voidRegisterNavigateTool(router, matchRoute, [{"path":"/"}]);',
    );
  });
});
