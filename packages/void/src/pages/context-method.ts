import type { Context } from 'hono';

/**
 * Replace one of this request's `Context` methods. The returned function puts back what was
 * there before. Hono 4 keeps these methods in writable fields. Hono 5 defines them as getters
 * on the class, which throw on assignment, so the replacement is the context's own property.
 */
export function replaceContextMethod<
  C extends Context,
  K extends 'header' | 'notFound' | 'redirect',
>(c: C, name: K, method: C[K]): () => void {
  const previous = Object.getOwnPropertyDescriptor(c, name);
  Object.defineProperty(c, name, {
    configurable: true,
    enumerable: true,
    writable: true,
    value: method,
  });
  return () => {
    if (previous) {
      Object.defineProperty(c, name, previous);
    } else {
      Reflect.deleteProperty(c, name);
    }
  };
}
