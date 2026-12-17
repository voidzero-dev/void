/** An object literal or `Object.create(null)`, not an array, class instance or other built-in. */
export function isPlainObject<Value>(value: Value): value is Value & Record<string, unknown> {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}
