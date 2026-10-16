/**
 * Client-side variant of `void/image`, selected via the `browser` export
 * condition. Image generation runs on the server only, so browsers get the
 * optimization exports that `Image` and `getImageProps()` use.
 */
export * from '../../image/index.ts';
