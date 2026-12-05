// @vitest-environment happy-dom

import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';
import type { FormSubmitResult } from 'void/pages-client';
import { useAgentTool, useFormTool } from '../../src/react.ts';
import type { AgentToolResult } from '../../src/react.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type RegisteredTool = {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  execute(input: unknown, options: { signal: AbortSignal }): Promise<AgentToolResult>;
};

let tools: Map<string, RegisteredTool>;
let root: Root | undefined;

beforeEach(() => {
  tools = new Map();
  Object.defineProperty(document, 'modelContext', {
    configurable: true,
    value: {
      registerTool(tool: RegisteredTool, { signal }: { signal: AbortSignal }) {
        tools.set(tool.name, tool);
        signal.addEventListener('abort', () => tools.delete(tool.name), { once: true });
        return Promise.resolve();
      },
    },
  });
});

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = undefined;
  }
  Reflect.deleteProperty(document, 'modelContext');
});

function render(element: ReturnType<typeof createElement>) {
  root = createRoot(document.createElement('div'));
  act(() => root?.render(element));
}

async function call(name: string, input: unknown = {}): Promise<AgentToolResult> {
  const tool = tools.get(name);
  if (!tool) {
    throw new Error(`Tool "${name}" is not registered.`);
  }
  let result: AgentToolResult | undefined;
  await act(async () => {
    result = await tool.execute(input, { signal: new AbortController().signal });
  });
  return result as AgentToolResult;
}

describe('useAgentTool', () => {
  it('registers while mounted and calls the latest execute', async () => {
    let setLabel!: (label: string) => void;
    function Tool() {
      const [label, update] = useState('first');
      setLabel = update;
      useAgentTool({ name: 'label', description: 'Read the label', execute: () => label });
      return null;
    }
    render(createElement(Tool));
    expect((await call('label')).content[0]?.text).toBe('first');

    act(() => setLabel('second'));
    expect((await call('label')).content[0]?.text).toBe('second');

    act(() => root?.unmount());
    root = undefined;
    expect(tools.has('label')).toBe(false);
  });
});

describe('useFormTool', () => {
  it('fills the form with setData and submits it', async () => {
    const setData = vi.fn();
    const submit = vi.fn(async (): Promise<FormSubmitResult> => ({ status: 'success' }));
    function Form() {
      useFormTool(
        { pending: false, data: { name: '', email: '' }, setData, submit },
        { name: 'add_user', description: 'Add a user' },
      );
      return null;
    }
    render(createElement(Form));

    expect(tools.get('add_user')?.inputSchema).toMatchObject({
      properties: { name: { type: 'string' }, email: { type: 'string' } },
    });
    const result = await call('add_user', { name: 'Ada', email: 'ada@example.com' });

    expect(setData).toHaveBeenCalledWith('name', 'Ada');
    expect(setData).toHaveBeenCalledWith('email', 'ada@example.com');
    expect(submit).toHaveBeenCalledOnce();
    expect(result.isError).toBeUndefined();
  });
});
