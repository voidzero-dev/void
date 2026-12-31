import type { Context } from 'hono';

/**
 * Runs `onAssign` after each assignment to `c.res`, with what was assigned and the response that was
 * there before. `c.header()` doesn't assign it.
 */
export function watchResponse(
  c: Context,
  onAssign: (assigned: Response | undefined, before: Response | undefined) => void,
): void {
  const descriptor =
    Object.getOwnPropertyDescriptor(c, 'res') ??
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(c), 'res');
  if (descriptor?.get && descriptor.set) {
    // oxlint-disable-next-line typescript/unbound-method -- Call the original on the Hono context.
    const { set } = descriptor;
    Object.defineProperty(c, 'res', {
      ...descriptor,
      configurable: true,
      set(response: Response | undefined) {
        const before = c.finalized ? c.res : undefined;
        set.call(c, response);
        onAssign(response, before);
      },
    });
  }
}

/**
 * Replace one of this request's `Context` methods. The returned function puts back what was
 * there before. Hono 4 keeps these methods in writable fields. Hono 5 defines them as getters
 * on the class, which throw on assignment, so the replacement is the context's own property.
 */
export function replaceContextMethod<
  C extends Context,
  K extends 'body' | 'header' | 'newResponse' | 'notFound' | 'redirect' | 'status',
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
      delete c[name];
    }
  };
}
