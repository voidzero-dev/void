import { onCleanup, onMount } from 'solid-js';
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

/** Offer a WebMCP tool to agents in the browser while the component is mounted. */
export function useAgentTool<TInput>(tool: AgentTool<TInput>): void {
  onMount(() => {
    onCleanup(registerAgentTool(tool));
  });
}

/**
 * Let agents fill in and submit a `useForm()` form while the component is mounted. A call fills
 * in the values the user sees, then submits the form, unless `confirm` is set.
 */
export function useFormTool(form: SettersForm, options: FormToolOptions): void {
  onMount(() => {
    onCleanup(
      registerFormAgentTool(
        options,
        { ...(form.data as Record<string, unknown>) },
        agentFormHost(
          () => form,
          (field, value) => form.setData(field, value),
        ),
      ),
    );
  });
}
