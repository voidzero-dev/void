export type AssetBinding = { fetch: (request: Request) => Promise<Response> };

// Generated env types augment this stable global interface. Public module
// augmentation alone cannot reach CloudBindings after declaration bundling
// moves its source interface into a shared declaration chunk.
declare global {
  interface VoidGeneratedEnvBindings {
    readonly [key: string]: unknown;
  }

  /**
   * `cloudflare.images` on every deploy target. A result's methods return values on
   * Cloudflare and promises on a Void platform, which reaches Images over RPC, so they
   * are typed as either: `await` works on both, `.then()` is a type error, and so,
   * usually, is a missing `await`.
   */
  interface VoidImagesBinding extends Omit<ImagesBinding, 'input' | 'text'> {
    input(stream: ReadableStream<Uint8Array>, options?: ImageInputOptions): VoidImageTransformer;
    text(content: string, options: TextOptions): VoidImageTransformer;
  }
  interface VoidImageTransformer {
    transform(transform: ImageTransform): VoidImageTransformer;
    draw(
      image: ReadableStream<Uint8Array> | VoidImageTransformer,
      options?: ImageDrawOptions,
    ): VoidImageTransformer;
    output(options: ImageOutputOptions): Promise<VoidImageTransformationResult>;
  }
  type VoidImageTransformationResult = {
    [K in keyof ImageTransformationResult]: (
      ...args: Parameters<ImageTransformationResult[K]>
    ) =>
      | ReturnType<ImageTransformationResult[K]>
      | Promise<ReturnType<ImageTransformationResult[K]>>;
  };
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
  SANDBOX: DurableObjectNamespace<import('../sandbox/index.ts').VoidPlatformSandbox>;
  /** Node, Bun and Deno targets serve static files through a provider that takes only a `Request`. */
  ASSETS: AssetBinding;
  [key: string]: unknown;
}
