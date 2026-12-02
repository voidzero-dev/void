import { isRecord } from '@void/deploy-core';
import { isCleanCommandExit } from './execute.ts';
import type { CloudflareCommandRunner } from './execute.ts';
import type { WorkflowScheduleCleanup } from './operations.ts';

export function isLocalWorkflow(
  value: unknown,
  workerName: unknown,
): value is Record<string, unknown> {
  return isRecord(value) && (value.script_name === undefined || value.script_name === workerName);
}

export function workflowScheduleCount(value: unknown): number {
  return Array.isArray(value)
    ? value.length
    : Number(typeof value === 'string' && value.length > 0);
}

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
        isLocalWorkflow(binding, config.name) &&
        binding.class_name === className &&
        binding.name === settings.name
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

/** null when the provider could not confirm the recorded schedule's current owner and state. */
export async function inspectWorkflowSchedule(
  target: { runWrangler: CloudflareCommandRunner; workerName: string; configPath?: string },
  entry: WorkflowScheduleCleanup,
): Promise<boolean | null> {
  const { runWrangler, workerName, configPath } = target;
  const checked = await runWrangler(
    {
      ...entry,
      type: 'triggers.clear-workflow-schedules',
      workerName,
      configPath,
      inspectOnly: true,
    },
    { capture: true },
  );
  return isCleanCommandExit(checked) && typeof checked.data === 'boolean' ? checked.data : null;
}
