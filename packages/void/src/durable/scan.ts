import { join } from 'pathslash';
import { listDirectoryFiles } from '../project/source-tree.ts';
import { isDeclarationFile, MODULE_EXTENSIONS } from '../shared/file-extensions.ts';
import { readResourceDefinition } from '../shared/resource-definition.ts';
import { resourceNameWords } from '../shared/resource-name.ts';
import { deriveFromSource } from '../shared/source-analysis-cache.ts';

type DurableResourceIdentity = {
  bindingName: string;
  className: string;
  migrationTag: string;
};

export type DurableObjectModule = DurableResourceIdentity & {
  filePath: string;
  name?: string;
};

const MODULE_PATTERN = new RegExp(`\\.(?:${MODULE_EXTENSIONS.join('|')})$`);

export function inferDurableResourceName(filePath: string): string {
  return filePath.replaceAll('\\', '/').split('/').at(-1)?.replace(MODULE_PATTERN, '') ?? '';
}

const DURABLE_HELPERS = ['defineDurableState', 'defineDurableObject'] as const;

export function deriveDurableResourceIdentity(name: string): DurableResourceIdentity {
  const parts = resourceNameWords(name);
  const classBase = parts.map((part) => part[0].toUpperCase() + part.slice(1)).join('');
  return {
    bindingName: parts.join('_').toUpperCase(),
    className: `${classBase}DurableObject`,
    migrationTag: `void-durable-${parts.join('-').toLowerCase()}-v1`,
  };
}

export function scanDurableObjectModules(root: string): Array<DurableObjectModule> {
  const directory = join(root, 'durable-objects');
  const modules = listDirectoryFiles(directory)
    .filter((fileName) => MODULE_PATTERN.test(fileName) && !isDeclarationFile(fileName))
    .sort((a, b) => a.localeCompare(b))
    .map((fileName) => {
      const filePath = join(directory, fileName);
      const definition = deriveFromSource(filePath, 'durable-definition', (source) =>
        readResourceDefinition(filePath, source, 'void/durable', DURABLE_HELPERS),
      );
      const name = definition?.name;
      const resourceName = name ?? inferDurableResourceName(fileName);
      if (resourceNameWords(resourceName).length === 0) {
        throw new Error(`durable: cannot derive a name from durable-objects/${fileName}.`);
      }
      return {
        filePath,
        ...deriveDurableResourceIdentity(resourceName),
        ...(name === undefined ? {} : { name }),
      };
    });

  const bindings = new Set<string>();
  const classes = new Set<string>();
  for (const module of modules) {
    if (bindings.has(module.bindingName) || classes.has(module.className)) {
      throw new Error(
        `durable: duplicate generated name for '${module.filePath}'. Choose a different resource name or rename one of the durable-objects files.`,
      );
    }
    bindings.add(module.bindingName);
    classes.add(module.className);
  }
  return modules;
}
