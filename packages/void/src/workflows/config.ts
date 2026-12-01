import { workflowExports, isLocalWorkflow } from '@void/deploy-cloudflare';
import { bindingEntriesForField } from '../cli/wrangler.ts';
import { cloudflareWorkflowName } from './scan.ts';
import type { WorkflowModule } from './scan.ts';

type InferredWorkflow = { name: string; binding: string; class_name: string };
type WorkflowPlan = { additions: Array<InferredWorkflow>; entries: Array<Record<string, unknown>> };

/** Keep authored bindings and add only the missing local definitions. */
export function planWorkflows(
  config: { workflows?: unknown; exports?: unknown },
  modules: ReadonlyArray<Pick<WorkflowModule, 'bindingName' | 'className' | 'resourceName'>>,
  workerName: string,
): WorkflowPlan {
  const existing = bindingEntriesForField('workflows', config.workflows).map(({ entry }) => entry);
  const byBinding = new Map(existing.map((entry) => [entry.binding, entry]));
  if (byBinding.size !== existing.length) {
    throw new Error('workflows: each configured Workflow needs a unique binding.');
  }
  const declarations = workflowExports(config.exports);
  const bindingByName = new Map(existing.map(({ name, binding }) => [name, binding]));
  const additions: Array<InferredWorkflow> = [];
  for (const module of modules) {
    const configured = byBinding.get(module.bindingName);
    if (configured) {
      if (configured.class_name !== module.className || !isLocalWorkflow(configured, workerName)) {
        throw new Error(
          `workflows: binding '${module.bindingName}' is already configured for another Workflow, but workflows/ requires class '${module.className}'.`,
        );
      }
      continue;
    }
    const declaredName = declarations[module.className]?.name;
    const name =
      typeof declaredName === 'string'
        ? declaredName
        : cloudflareWorkflowName(module.resourceName, workerName);
    if (bindingByName.has(name)) {
      throw new Error(
        `workflows: Workflow name '${name}' is already configured for binding '${String(bindingByName.get(name))}'.`,
      );
    }
    bindingByName.set(name, module.bindingName);
    additions.push({ name, binding: module.bindingName, class_name: module.className });
  }
  return { additions, entries: [...existing, ...additions] };
}
