import { isRecord } from '@void/deploy-core';
import { isProjectId } from '@voidcloud/api/id';
import { readUsageSigningKey, signUsageEvent } from '@voidcloud/api/usage-auth';
import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';
import { isPlatformDisabled } from './platform-lifecycle.ts';
import type { Env } from './types.ts';

/**
 * Identity the API sets on a tenant's Images service binding. Cloudflare fixes
 * `props` at upload time, so tenant code cannot claim another project.
 */
export type ImagesProps = Readonly<{ projectId: string }>;

export function imagesUnavailable(feature: string): string {
  return `${feature} is not available on Void platform deploys. Deploy with \`void deploy --platform cloudflare\` to use your own Images binding.`;
}

/** One `input()` chain, run on the platform account's binding at `output()`. */
export type ImageTransformation = Readonly<{
  stream: ReadableStream<Uint8Array>;
  input: ImageInputOptions | undefined;
  transforms: ReadonlyArray<ImageTransform>;
  output: ImageOutputOptions;
}>;

type Transform = (transformation: ImageTransformation) => Promise<ImageTransformationResult>;

/** Tenant input crosses RPC untyped. Cloudflare validates the fields; the shape is checked here. */
function assertOptions(value: unknown, name: string): void {
  if (!isRecord(value)) {
    throw new TypeError(`Images ${name} must be an object.`);
  }
}

export function imagesBlockKey(projectId: string): string {
  return `images-block:${projectId}`;
}

/** Bill one transformation; the API counts it toward the owner's monthly limit. */
async function enqueueImagesUsage(env: Env, signingKey: string, projectId: string): Promise<void> {
  const callId = crypto.randomUUID();
  try {
    if (!env.USAGE_QUEUE) {
      throw new Error('usage queue binding is unavailable');
    }
    // The consumer resolves the owner and slug from PostgreSQL; these are hints.
    await env.USAGE_QUEUE.send(
      await signUsageEvent(signingKey, 'proxy-images', `images:${callId}`, {
        projectId,
        userId: '',
        slug: '',
        requests: 0,
        responseBytes: 0,
        imagesCallId: callId,
      }),
    );
  } catch (error) {
    console.error(JSON.stringify({ event: 'images_usage_unrecorded', projectId }), error);
  }
}

/** The account binding a project may use, or the reason it may not. */
export async function admitImages(env: Env, projectId: unknown): Promise<ImagesBinding> {
  if (typeof projectId !== 'string' || !isProjectId(projectId)) {
    throw new Error('This Images binding has no valid project identity.');
  }
  if (await isPlatformDisabled(env)) {
    throw new Error('Platform disabled');
  }
  if (!env.IMAGES) {
    throw new Error('This Void platform does not enable Cloudflare Images.');
  }
  return env.IMAGES;
}

/** Run and bill one transformation for a project on the platform account's binding. */
export async function runImageTransformation(
  env: Env,
  waitUntil: (promise: Promise<unknown>) => void,
  projectId: unknown,
  transformation: ImageTransformation,
): Promise<ImageTransformationResult> {
  const images = await admitImages(env, projectId);
  const project = String(projectId);
  if (await env.ROUTING.get(imagesBlockKey(project), { cacheTtl: 60 })) {
    console.log(JSON.stringify({ event: 'images_transformation_limited', projectId }));
    throw new Error('Cloudflare Images usage limit exceeded for this billing month.');
  }
  // Fail closed before running a transformation that could not be billed.
  const signingKey = await readUsageSigningKey(env.ROUTING);
  if (!signingKey) {
    throw new Error('Usage metering is not initialized. Check the platform API /health endpoint.');
  }
  let transformer = images.input(transformation.stream, transformation.input);
  for (const transform of transformation.transforms) {
    transformer = transformer.transform(transform);
  }
  const result = await transformer.output(transformation.output);
  waitUntil(enqueueImagesUsage(env, signingKey, project));
  return result;
}

/** A transformation's output, read like the native binding's result. */
class ImageResult extends RpcTarget {
  readonly #result: ImageTransformationResult;

  constructor(result: ImageTransformationResult) {
    super();
    this.#result = result;
  }

  response(options?: ImageTransformationResponseOptions): Response {
    return this.#result.response(options);
  }

  image(options?: ImageTransformationOutputOptions): ReadableStream<Uint8Array> {
    return this.#result.image(options);
  }

  contentType(): string {
    return this.#result.contentType();
  }
}

/** Collects transforms like the native transformer and runs them on `output()`. */
class ImageTransformer extends RpcTarget {
  readonly #transform: Transform;
  readonly #stream: ReadableStream<Uint8Array>;
  readonly #input: ImageInputOptions | undefined;
  readonly #transforms: Array<ImageTransform> = [];

  constructor(
    transform: Transform,
    stream: ReadableStream<Uint8Array>,
    input: ImageInputOptions | undefined,
  ) {
    super();
    this.#transform = transform;
    this.#stream = stream;
    this.#input = input;
  }

  transform(transform: ImageTransform): this {
    assertOptions(transform, 'transform options');
    this.#transforms.push(transform);
    return this;
  }

  draw(): never {
    throw new Error(imagesUnavailable('draw()'));
  }

  async output(output: ImageOutputOptions): Promise<ImageResult> {
    assertOptions(output, 'output options');
    return new ImageResult(
      await this.#transform({
        stream: this.#stream,
        input: this.#input,
        transforms: this.#transforms,
        output,
      }),
    );
  }
}

/**
 * Tenant Images binding on Void platforms. `info()` and the `input()`,
 * `transform()`, `output()` chain match the native binding. Every call crosses
 * RPC, so the result's `response()`, `image()` and `contentType()` return promises.
 */
export class Images extends WorkerEntrypoint<Env, ImagesProps> {
  async info(
    stream: ReadableStream<Uint8Array>,
    options?: ImageInputOptions,
  ): Promise<ImageInfoResponse> {
    return (await admitImages(this.env, this.ctx.props?.projectId)).info(stream, options);
  }

  input(stream: ReadableStream<Uint8Array>, options?: ImageInputOptions): ImageTransformer {
    const { env, ctx } = this;
    const projectId = ctx.props?.projectId;
    return new ImageTransformer(
      (transformation) =>
        runImageTransformation(env, (promise) => ctx.waitUntil(promise), projectId, transformation),
      stream,
      options,
    );
  }

  text(): never {
    throw new Error(imagesUnavailable('text()'));
  }
}
