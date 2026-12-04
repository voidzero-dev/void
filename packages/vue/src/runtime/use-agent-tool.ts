import { registerAgentTool } from 'void/pages-client';
import type { AgentTool } from 'void/pages-client';
import { onMounted, onUnmounted } from 'vue';

/** Offer a WebMCP tool to agents in the browser while the component is mounted. */
export function useAgentTool<TInput>(tool: AgentTool<TInput>): void {
  let unregister: (() => void) | undefined;
  onMounted(() => {
    unregister = registerAgentTool(tool);
  });
  onUnmounted(() => unregister?.());
}
