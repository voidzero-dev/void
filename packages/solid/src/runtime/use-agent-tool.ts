import { onCleanup, onMount } from 'solid-js';
import { registerAgentTool } from 'void/pages-client';
import type { AgentTool } from 'void/pages-client';

/** Offer a WebMCP tool to agents in the browser while the component is mounted. */
export function useAgentTool<TInput>(tool: AgentTool<TInput>): void {
  onMount(() => {
    onCleanup(registerAgentTool(tool));
  });
}
