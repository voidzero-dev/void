import { useEffect, useInsertionEffect, useRef } from 'react';
import { registerAgentTool } from 'void/pages-client';
import type { AgentTool } from 'void/pages-client';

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
      enabled: () => {
        const enabled = latest.current.enabled;
        return typeof enabled === 'function' ? enabled() : enabled !== false;
      },
      execute: (input, context) => latest.current.execute(input, context),
    });
  }, [key]);
}
