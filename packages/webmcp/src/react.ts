import { useEffect, useInsertionEffect, useRef } from 'react';
import { agentFormHost, registerAgentTool, registerFormAgentTool } from './tools.ts';
import type { AgentForm, AgentTool, FormToolOptions } from './tools.ts';

export {
  defineAgentTool,
  isWebMcpSupported,
  type AgentTool,
  type AgentToolAnnotations,
  type AgentToolContext,
  type AgentToolResult,
  type FormToolOptions,
} from './tools.ts';

type SettersForm = AgentForm & { setData(field: string, value: unknown): void };

function isEnabled(enabled: AgentTool['enabled']): boolean {
  return typeof enabled === 'function' ? enabled() : enabled !== false;
}

/**
 * Offer a WebMCP tool to agents in the browser while the component is mounted. Calls use the
 * latest `execute` and `enabled`; a changed name, description or schema registers the tool again.
 */
export function useAgentTool<TInput>(tool: AgentTool<TInput>): void {
  const latest = useRef(tool);
  useInsertionEffect(() => {
    latest.current = tool;
  }, [tool]);
  const key = JSON.stringify([
    tool.name,
    tool.title,
    tool.description,
    tool.inputSchema,
    tool.annotations,
  ]);
  useEffect(() => {
    return registerAgentTool<TInput>({
      ...latest.current,
      enabled: () => isEnabled(latest.current.enabled),
      execute: (input, context) => latest.current.execute(input, context),
    });
  }, [key]);
}

/**
 * Let agents fill in and submit a `useForm()` form while the component is mounted. A call fills
 * in the values the user sees, then submits the form, unless `confirm` is set.
 */
export function useFormTool(form: SettersForm, options: FormToolOptions): void {
  const latest = useRef({ form, options });
  useInsertionEffect(() => {
    latest.current = { form, options };
  }, [form, options]);
  const key = JSON.stringify([
    options.name,
    options.title,
    options.description,
    options.method,
    options.confirm,
    options.annotations,
    options.inputSchema,
  ]);
  useEffect(() => {
    const { form: current, options: initial } = latest.current;
    return registerFormAgentTool(
      { ...initial, enabled: () => isEnabled(latest.current.options.enabled) },
      { ...(current.data as Record<string, unknown>) },
      agentFormHost(
        () => latest.current.form,
        (field, value) => latest.current.form.setData(field, value),
      ),
    );
  }, [key]);
}
