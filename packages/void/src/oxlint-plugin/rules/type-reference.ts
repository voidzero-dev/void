import type { Reference } from 'vite-plus/lint/plugins';

/** Whether a name is only used as a type, so that nothing of it is left when the code runs. */
export function isTypeOnly(reference: Reference): boolean {
  // The scope manager adds these in TypeScript code. A name in `export { name }` can be both.
  const { isTypeReference, isValueReference } = reference as Reference & {
    isTypeReference?: boolean;
    isValueReference?: boolean;
  };
  if (isTypeReference && !isValueReference) {
    return true;
  }
  let { parent } = reference.identifier;
  while (parent?.type === 'TSQualifiedName') {
    ({ parent } = parent);
  }
  return parent?.type === 'TSTypeQuery';
}
