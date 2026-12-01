import { requireRuntimeBinding } from './env/runtime.ts';

type ResourceBinding<T> = {
  bind: (name: string, resourceName?: string) => void;
  get: () => T;
};

/** Connect a file-based definition to the binding selected by the generated Worker. */
export function createResourceBinding<T>(
  definition: { name?: string },
  directory: 'workflows' | 'durable-objects',
  helper: string,
): ResourceBinding<T> {
  const prefix = directory === 'workflows' ? 'workflows' : 'durable';
  const noun = helper === 'defineDurableState()' ? 'state definition' : 'definition';
  let binding: string | undefined;
  return {
    bind(name, resourceName) {
      if (definition.name !== resourceName) {
        throw new Error(
          `${prefix}: name must be statically discoverable in ${helper}. Run void info to inspect this definition.`,
        );
      }
      if (binding && binding !== name) {
        throw new Error(
          `${prefix}: ${noun} is already bound to '${binding}' and cannot also bind to '${name}'.`,
        );
      }
      binding = name;
    },
    get() {
      if (!binding) {
        throw new Error(
          `${prefix}: this ${noun} is not bound. Default-export it from a file in ${directory}/.`,
        );
      }
      return requireRuntimeBinding<T>(binding);
    },
  };
}
