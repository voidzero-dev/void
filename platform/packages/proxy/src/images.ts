import { isRecord } from '@void/deploy-core';
import { platformFeatureOffMessage } from '@void/platform';
import { withFeatureSettings } from '@voidcloud/api/feature-settings';
import { isProjectId } from '@voidcloud/api/id';
import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';
import { proxyCapabilityEnabled } from './capabilities.ts';
import { admitMetered, isUsageBlocked } from './metered.ts';
import type { MeteredCapability } from './metered.ts';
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

const IMAGES_METERING: MeteredCapability = {
  resource: 'images',
  source: 'proxy-images',
  label: 'Cloudflare Images',
  limitedEvent: 'images_transformation_limited',
};

/** Documented, so apps can tell a monthly limit from other failures. */
export const IMAGES_USAGE_LIMIT_MESSAGE =
  'Cloudflare Images usage limit exceeded for this billing month.';

/** `ImagesError.code` does not cross RPC, so it travels in the message. */
async function withImagesErrorCode<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const code = isRecord(error) && typeof error.code === 'number' ? error.code : undefined;
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(code === undefined ? message : `Cloudflare Images error ${code}: ${message}`, {
      cause: error,
    });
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
  const settings = await withFeatureSettings(env);
  // Hosted Void Cloud sets no capabilities, which turns the older ones on. This one is off there.
  if (
    !settings.PLATFORM_CAPABILITIES ||
    !proxyCapabilityEnabled(settings.PLATFORM_CAPABILITIES, 'images')
  ) {
    throw new Error(platformFeatureOffMessage('images', settings));
  }
  if (!env.IMAGES) {
    // A CLI from before the setting only binds Images when it was on at its last upgrade.
    throw new Error(
      'Images is on, but the platform needs an upgrade to use it. A platform administrator can run `void platform upgrade`.',
    );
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
  const admission = await admitMetered(env, IMAGES_METERING, project, {});
  if (!admission.ok) {
    // Fail closed before running a transformation that could not be billed.
    throw new Error(
      admission.reason === 'metering_unavailable'
        ? 'Usage metering is not initialized. Check the platform API /health endpoint.'
        : IMAGES_USAGE_LIMIT_MESSAGE,
    );
  }
  let transformer = images.input(transformation.stream, transformation.input);
  for (const transform of transformation.transforms) {
    transformer = transformer.transform(transform);
  }
  const output = transformer.output(transformation.output);
  const result = await withImagesErrorCode(() => output);
  admission.bill(waitUntil, (callId) => ({ imagesCallId: callId }), {});
  recordImage(env, project);
  return result;
}

/**
 * Report one image to the requests dataset, like a Browser Run Quick Action: without a request or
 * bytes, so those totals ignore the row. The Features page counts these rows by project. The limit
 * is enforced from the usage event.
 */
function recordImage(env: Env, projectId: string): void {
  try {
    env.ANALYTICS?.writeDataPoint({
      indexes: [projectId],
      blobs: [projectId, 'images', '', '200', '', ''],
      doubles: [0, 0, 0, 0],
    });
  } catch (error) {
    console.error(JSON.stringify({ event: 'image_unreported', projectId }), error);
  }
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
    const images = await admitImages(this.env, this.ctx.props?.projectId);
    // Unbilled, like Cloudflare's own info(), but still refused while the project is blocked.
    if (await isUsageBlocked(this.env, 'images', String(this.ctx.props?.projectId))) {
      throw new Error(IMAGES_USAGE_LIMIT_MESSAGE);
    }
    return withImagesErrorCode(() => images.info(stream, options));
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

  /** Hosted Images would be an unmetered path into the platform account's storage. */
  get hosted(): never {
    throw new Error(imagesUnavailable('hosted'));
  }
}
