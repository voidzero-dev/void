/**
 * Body stream of a static asset served by `env.ASSETS` through an application
 * not-found fallback, keyed by the dispatched request. Lets the image
 * optimizer distinguish a static file from an application route when both run
 * through `app.fetch`, while still detecting middleware that replaces the body.
 */
export const staticAssetBodies: WeakMap<Request, ReadableStream | null> = new WeakMap();
