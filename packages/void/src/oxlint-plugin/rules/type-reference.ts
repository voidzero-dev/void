import type { Reference } from 'vite-plus/lint/plugins';

/** Whether a name is only used as a type, so that nothing of it is left when the code runs. */
export function isTypeOnly(reference: Reference): boolean {
  // The scope manager adds this in TypeScript code.
  if ('isTypeReference' in reference && reference.isTypeReference) {
    return true;
  }
  let { parent } = reference.identifier;
  while (parent?.type === 'TSQualifiedName') {
    ({ parent } = parent);
  }
  return parent?.type === 'TSTypeQuery';
}
