import { isPlainObject } from '../shared/plain-object.ts';

export function isEqualFormValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }

    for (let index = 0; index < a.length; index += 1) {
      if (
        Object.hasOwn(a, index) !== Object.hasOwn(b, index) ||
        !isEqualFormValue(a[index], b[index])
      ) {
        return false;
      }
    }
    return true;
  }

  if (isPlainObject(a) || isPlainObject(b)) {
    if (!isPlainObject(a) || !isPlainObject(b)) {
      return false;
    }

    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) {
      return false;
    }

    return aKeys.every((key) => Object.hasOwn(b, key) && isEqualFormValue(a[key], b[key]));
  }

  return false;
}
