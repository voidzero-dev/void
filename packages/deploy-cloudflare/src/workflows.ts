import { isRecord } from '@void/deploy-core';

export function workflowExports(value: unknown): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    Object.entries(isRecord(value) ? value : {}).filter(
      (entry): entry is [string, Record<string, unknown>] =>
        isRecord(entry[1]) && entry[1].type === 'workflow',
    ),
  );
}

/** Capture bindings with their export settings and retain declarations that expose only ctx.exports. */
export function readWorkflowDeclarations(config: Record<string, unknown>): Array<unknown> {
  const bindings: ReadonlyArray<unknown> = Array.isArray(config.workflows) ? config.workflows : [];
  const workflows = [...bindings];
  for (const [className, declaration] of Object.entries(workflowExports(config.exports))) {
    const { type, ...settings } = declaration;
    let bound = false;
    for (const [index, binding] of workflows.entries()) {
      if (
        isRecord(binding) &&
        binding.class_name === className &&
        binding.name === settings.name &&
        (binding.script_name === undefined || binding.script_name === config.name)
      ) {
        workflows[index] = { ...settings, ...binding };
        bound = true;
      }
    }
    if (!bound) {
      workflows.push({ ...settings, type, class_name: className });
    }
  }
  return workflows;
}
