import type { Reference } from 'vite-plus/lint/plugins';

/** Whether a name can only be a type. In `export default R2Bucket`, it can also be a value. */
export function isTypeName(reference: Reference): boolean {
  // The scope manager adds these in TypeScript code.
  const { isTypeReference, isValueReference } = reference as Reference & {
    isTypeReference?: boolean;
    isValueReference?: boolean;
  };
  return isTypeReference === true && isValueReference !== true;
}

/** Whether a name is only used as a type, so that nothing of it is left when the code runs. */
export function isTypeOnly(reference: Reference): boolean {
  let { parent } = reference.identifier;
  while (parent?.type === 'TSQualifiedName') {
    ({ parent } = parent);
  }
  return isTypeName(reference) || parent?.type === 'TSTypeQuery';
}
