export type AssetBinding = { fetch: (request: Request) => Promise<Response> };

// Generated env types augment this stable global interface. Public module
// augmentation alone cannot reach CloudBindings after declaration bundling
// moves its source interface into a shared declaration chunk.
declare global {
  interface VoidGeneratedEnvBindings {
    readonly [key: string]: unknown;
  }
}

/**
 * Worker bindings shared by route handlers and Workflows.
 *
 * Augmented by the generated `.void/env.d.ts` so user-declared env keys
 * become typed on `c.env`. The index signature keeps untyped access
 * working for bindings that aren't in the schema (queues, custom
 * bindings, etc.).
 */
export interface CloudBindings extends VoidGeneratedEnvBindings {
  DB: D1Database;
  KV: KVNamespace;
  STORAGE: R2Bucket;
  AI: Ai;
  IMAGES: ImagesBinding;
  SANDBOX: DurableObjectNamespace<import('../sandbox/index.ts').VoidPlatformSandbox>;
  /** Node, Bun and Deno targets serve static files through a provider that takes only a `Request`. */
  ASSETS: AssetBinding;
  [key: string]: unknown;
}
