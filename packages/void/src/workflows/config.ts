import {
  workflowExports,
  isLocalWorkflow,
  readWorkflowDeclarations,
} from '@void/deploy-cloudflare';
import { isWorkflowSettings } from '@void/deploy-core';
import type { WorkflowDefinition } from '@void/deploy-core';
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

/** Keep project-local class settings; the platform allocates the account-scoped names. */
export function managedWorkflowDefinitions(
  config: Record<string, unknown> = {},
  modules: ReadonlyArray<WorkflowModule>,
): Array<WorkflowDefinition> {
  if (!modules.length && !config.workflows && !config.exports) {
    return [];
  }
  const workerName = typeof config.name === 'string' ? config.name : '';
  const { entries } = planWorkflows(config, modules, workerName);
  const definitions = readWorkflowDeclarations({ ...config, name: workerName, workflows: entries });
  const byClass = new Map(modules.map((module) => [module.className, module]));
  return definitions.map((entry) => {
    if (!isLocalWorkflow(entry, workerName) || typeof entry.class_name !== 'string') {
      throw new Error('workflows: Void platforms require a local definition in workflows/.');
    }
    const module = byClass.get(entry.class_name);
    if (!module || entry.binding !== module.bindingName) {
      throw new Error(
        'workflows: a managed Workflow binding must match its definition in workflows/.',
      );
    }
    const {
      class_name: className,
      binding: bindingName,
      name: _name,
      type: _type,
      script_name: _scriptName,
      schedules,
      ...settings
    } = entry;
    if (schedules !== undefined) {
      const list: ReadonlyArray<unknown> = Array.isArray(schedules) ? schedules : [schedules];
      settings.schedules = list.map((cron) => (typeof cron === 'string' ? { cron } : cron));
    }
    if (!isWorkflowSettings(settings)) {
      throw new Error('workflows: invalid settings for ' + className + '.');
    }
    return Object.keys(settings).length
      ? { className, bindingName, settings }
      : { className, bindingName };
  });
}
