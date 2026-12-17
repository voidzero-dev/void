import { join } from 'pathslash';
import { hasDotSegment, listSourceFiles } from '../project/source-tree.ts';
import {
  COMMONJS_EXTENSIONS,
  isDeclarationFile,
  ROUTE_EXTENSIONS,
} from '../shared/file-extensions.ts';
import { readResourceDefinition } from '../shared/resource-definition.ts';
import { resourceNameWords } from '../shared/resource-name.ts';
import { deriveFromSource } from '../shared/source-analysis-cache.ts';

export type WorkflowModule = {
  filePath: string;
  /** Path relative to `workflows/`, with `/` separators. */
  relativePath: string;
  definition: 'defineWorkflow' | 'defineWorkflowEntrypoint';
  bindingName: string;
  className: string;
  /** Kebab-case resource name. Cloudflare Workflow names are derived from it. */
  resourceName: string;
  name?: string;
};

const WORKFLOW_EXTENSIONS = [...ROUTE_EXTENSIONS, ...COMMONJS_EXTENSIONS];
const MODULE_PATTERN = new RegExp(`\\.(?:${WORKFLOW_EXTENSIONS.join('|')})$`);

const WORKFLOW_HELPERS = ['defineWorkflow', 'defineWorkflowEntrypoint'] as const;

export function inferWorkflowResourceName(relativePath: string): string {
  return relativePath.replaceAll('\\', '/').replace(MODULE_PATTERN, '').replaceAll('/', '-');
}

export function deriveWorkflowResourceIdentity(
  name: string,
): Pick<WorkflowModule, 'bindingName' | 'className' | 'resourceName'> {
  const parts = resourceNameWords(name);
  const classBase = parts.map((part) => part[0].toUpperCase() + part.slice(1)).join('');
  return {
    bindingName: `WORKFLOW_${parts.join('_').toUpperCase()}`,
    className: /^\d/.test(classBase) ? `Workflow${classBase}` : `${classBase}Workflow`,
    resourceName: parts.join('-').toLowerCase(),
  };
}

export function cloudflareWorkflowName(resourceName: string, workerName?: string): string {
  // Resource names contain only letters, digits and hyphens. The last underscore
  // always separates the original Worker name from its resource.
  const name = workerName ? `${workerName}_${resourceName}` : resourceName;
  if (name.length > 64) {
    throw new Error(
      `workflows: generated Workflow name '${name}' exceeds Cloudflare's limit of 64 characters. Choose a shorter name in cloudflare.workflows.`,
    );
  }
  return name;
}

export function scanWorkflowModules(root: string): Array<WorkflowModule> {
  const directory = join(root, 'workflows');
  const files = listSourceFiles(directory)
    .filter(
      (file) =>
        MODULE_PATTERN.test(file) &&
        !isDeclarationFile(file) &&
        !hasDotSegment(file) &&
        !file.split('/').some((segment) => segment.startsWith('_')),
    )
    .sort((a, b) => a.localeCompare(b));
  const modules: Array<WorkflowModule> = [];
  const seen = new Set<string>();
  for (const relativePath of files) {
    const filePath = join(directory, relativePath);
    const definition = deriveFromSource(filePath, 'workflow-definition', (source) =>
      readResourceDefinition(filePath, source, 'void/workflows', WORKFLOW_HELPERS),
    );
    if (!definition) {
      continue;
    }
    const { name } = definition;
    const resourceName = name ?? inferWorkflowResourceName(relativePath);
    const identity = deriveWorkflowResourceIdentity(resourceName);
    if (!identity.resourceName) {
      throw new Error(`workflows: cannot derive a name from workflows/${relativePath}.`);
    }
    if (seen.has(identity.bindingName) || seen.has(identity.className)) {
      throw new Error(
        `workflows: duplicate generated name for 'workflows/${relativePath}'. Choose a different resource name or rename one of the workflows files.`,
      );
    }
    seen.add(identity.bindingName);
    seen.add(identity.className);
    modules.push({
      filePath,
      relativePath,
      definition: definition.helper,
      ...identity,
      ...(name === undefined ? {} : { name }),
    });
  }
  return modules;
}
