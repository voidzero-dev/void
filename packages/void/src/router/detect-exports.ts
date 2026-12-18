import { readModuleExports } from '../shared/module-exports.ts';

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD']);

/**
 * The HTTP method names a route file exports as variables, functions or export
 * list entries, in source order. Type-only exports declare no handler.
 */
export function detectHttpExports(absPath: string): Array<string> {
  const methods: Array<string> = [];
  for (const { name, typeOnly, form } of readModuleExports(absPath).exports) {
    if (
      !typeOnly &&
      HTTP_METHODS.has(name) &&
      (form.type === 'variable' || form.type === 'function' || form.type === 'specifier')
    ) {
      methods.push(name);
    }
  }
  return methods;
}
