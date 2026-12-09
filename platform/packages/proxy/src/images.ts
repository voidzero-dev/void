import { canonicalJson, isRecord } from '@void/deploy-core';
import { isProjectId } from '@voidcloud/api/id';
import { isImageUsageCheck } from '@voidcloud/api/image-usage';
import type { ImageUsageCheck } from '@voidcloud/api/image-usage';
import { deriveProxyInternalAuth, PROXY_INTERNAL_AUTH_HEADER } from '@voidcloud/api/proxy-token';
import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';
import { PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE } from './platform-lifecycle.ts';
import type { Env, ImagesTransformer } from './types.ts';

/**
 * Identity the API sets on a tenant's Images service binding. Cloudflare
 * fixes `props` at upload time, so tenant code cannot claim another project.
 */
export type ImagesProps = Readonly<{ projectId: string }>;

/** The Images binding's own input limit; there is no point buffering more. */
export const IMAGES_INPUT_MAX_BYTES = 20_000_000;
/** Transformations chained on one input. */
const MAX_TRANSFORMS = 8;
const MAX_TRANSFORM_OPTIONS_BYTES = 4096;
/** Bounds each call to the API's usage counter. */
const USAGE_DEADLINE_MS = 5000;

export const IMAGES_DRAW_UNAVAILABLE =
  'Image overlays (draw()) are not available on Void platform deploys. Deploy with `void deploy --platform cloudflare` to use your own Images binding.';
export const IMAGES_LIMIT_MESSAGE =
  'The image transformation limit of this Void platform plan is reached for this month.';

/** Thrown to the tenant like an Images binding error; `code` survives only in-process. */
class ImagesError extends Error {
  override readonly name = 'ImagesError';
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

/**
 * Buffer an input stream within the size cap. Each chunk is kept once and
 * passed to `onChunk` as it arrives.
 */
async function readInput(
  stream: unknown,
  onChunk?: (chunk: Uint8Array) => Promise<void>,
): Promise<Array<Uint8Array>> {
  if (!(stream instanceof ReadableStream)) {
    throw new ImagesError('Images input must be a ReadableStream.');
  }
  const reader: ReadableStreamDefaultReader<unknown> = stream.getReader();
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return chunks;
      }
      if (!(value instanceof Uint8Array)) {
        throw new ImagesError('Images input must be a stream of bytes.');
      }
      size += value.byteLength;
      if (size > IMAGES_INPUT_MAX_BYTES) {
        throw new ImagesError('Images input must not exceed 20 MB.');
      }
      chunks.push(value);
      await onChunk?.(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

/**
 * Read an input and its fingerprint: what Cloudflare Images bills once per
 * month, a SHA-256 of the transformation parameters and the source bytes.
 * Output format and quality are not part of it.
 */
export async function readImage(
  stream: unknown,
  transforms: ReadonlyArray<Record<string, unknown>>,
): Promise<{ chunks: Array<Uint8Array>; fingerprint: string }> {
  const digest = new crypto.DigestStream('SHA-256');
  const writer = digest.getWriter();
  try {
    await writer.write(new TextEncoder().encode(`void-image-v1\n${canonicalJson(transforms)}\n`));
    const chunks = await readInput(stream, (chunk) => writer.write(chunk));
    await writer.close();
    const hash = new Uint8Array(await digest.digest);
    return {
      chunks,
      fingerprint: Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join(''),
    };
  } catch (error) {
    void writer.abort(error).catch(() => {});
    throw error;
  }
}

/** A stream over buffered chunks that lets each go once it is read. */
function streamOfChunks(chunks: Array<Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk) {
        controller.enqueue(chunk);
      } else {
        controller.close();
      }
    },
  });
}

async function usageCall(
  env: Env,
  projectId: string,
  action: 'check' | 'commit',
  fingerprint: string,
): Promise<Response> {
  const response = await env.API.fetch(`https://api/internal/image-usage/${projectId}/${action}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [PROXY_INTERNAL_AUTH_HEADER]: await deriveProxyInternalAuth(
        env.JWT_SECRET,
        'image-usage',
        projectId,
      ),
    },
    body: JSON.stringify({ fingerprint }),
    signal: AbortSignal.timeout(USAGE_DEADLINE_MS),
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`image usage ${action} failed with HTTP ${response.status}`);
  }
  return response;
}

async function checkUsage(
  env: Env,
  projectId: string,
  fingerprint: string,
): Promise<ImageUsageCheck> {
  const answer: unknown = await (await usageCall(env, projectId, 'check', fingerprint)).json();
  if (!isImageUsageCheck(answer)) {
    throw new Error('image usage check returned an invalid response');
  }
  return answer;
}

function logImages(event: string, data: Record<string, unknown>): void {
  console.log(JSON.stringify({ event, ...data }));
}

function projectIdentity(projectId: unknown): string {
  if (typeof projectId !== 'string' || !isProjectId(projectId)) {
    throw new ImagesError('This Images binding has no valid project identity.');
  }
  return projectId;
}

/** The transformed image, with the `ImageTransformationResult` methods of the native binding. */
export class ImageTransformationResult extends RpcTarget {
  readonly #bytes: Uint8Array;
  readonly #contentType: string;
  constructor(bytes: Uint8Array, contentType: string) {
    super();
    this.#bytes = bytes;
    this.#contentType = contentType;
  }
  image(): ReadableStream<Uint8Array> {
    return streamOfChunks([this.#bytes.slice()]);
  }
  contentType(): string {
    return this.#contentType;
  }
  response(): Response {
    return new Response(this.#bytes, { headers: { 'content-type': this.#contentType } });
  }
}

/**
 * One input and its transformations. The input is read and nothing reaches
 * Cloudflare Images until `output()`, which counts the transformation for
 * the project's account.
 */
export class ImageTransformer extends RpcTarget {
  readonly #env: Env;
  readonly #waitUntil: (promise: Promise<unknown>) => void;
  readonly #projectId: unknown;
  readonly #input: unknown;
  readonly #inputOptions: unknown;
  readonly #transforms: Array<Record<string, unknown>> = [];

  constructor(
    env: Env,
    waitUntil: (promise: Promise<unknown>) => void,
    projectId: unknown,
    stream: unknown,
    inputOptions: unknown,
  ) {
    super();
    this.#env = env;
    this.#waitUntil = waitUntil;
    this.#projectId = projectId;
    this.#input = stream;
    this.#inputOptions = inputOptions;
  }

  transform(transform: unknown): this {
    if (!isRecord(transform)) {
      throw new ImagesError('Image transformations must be objects.');
    }
    let serialized: string;
    try {
      serialized = JSON.stringify(transform);
    } catch {
      throw new ImagesError('Image transformations must be JSON-serializable.');
    }
    if (serialized.length > MAX_TRANSFORM_OPTIONS_BYTES) {
      throw new ImagesError('Image transformation options are too large.');
    }
    if (this.#transforms.length >= MAX_TRANSFORMS) {
      throw new ImagesError(`At most ${MAX_TRANSFORMS} transformations can be chained.`);
    }
    const copy: unknown = JSON.parse(serialized);
    if (!isRecord(copy)) {
      throw new ImagesError('Image transformations must be objects.');
    }
    this.#transforms.push(copy);
    return this;
  }

  draw(): never {
    throw new ImagesError(IMAGES_DRAW_UNAVAILABLE);
  }

  output(options: unknown): Promise<ImageTransformationResult> {
    return transformImage(this.#env, this.#waitUntil, {
      projectId: this.#projectId,
      input: this.#input,
      inputOptions: this.#inputOptions,
      transforms: this.#transforms,
      output: options,
    });
  }
}

/**
 * Run one transformation for a project with the platform's Images binding.
 * A fingerprint already counted this month adds no unit; a new one is refused
 * once the owner's plan limit is reached and committed once it succeeded.
 */
export async function transformImage(
  env: Env,
  waitUntil: (promise: Promise<unknown>) => void,
  request: {
    projectId: unknown;
    input: unknown;
    inputOptions: unknown;
    transforms: ReadonlyArray<Record<string, unknown>>;
    output: unknown;
  },
): Promise<ImageTransformationResult> {
  const projectId = projectIdentity(request.projectId);
  if (!isRecord(request.output)) {
    throw new ImagesError('Image output options must be an object.');
  }
  if (request.inputOptions !== undefined && !isRecord(request.inputOptions)) {
    throw new ImagesError('Image input options must be an object.');
  }
  if (
    env.PLATFORM_TRAFFIC_STATE === 'staging' ||
    env.PLATFORM_TRAFFIC_STATE === 'sandbox-drain' ||
    (env.PLATFORM_INSTALLATION_ID &&
      (await env.ROUTING.get(PLATFORM_DISABLED_KEY)) === PLATFORM_DISABLED_VALUE)
  ) {
    throw new ImagesError('Platform disabled');
  }
  const images = env.IMAGES;
  if (!images) {
    throw new ImagesError('This Void platform does not enable Cloudflare Images.');
  }

  const { chunks, fingerprint } = await readImage(request.input, request.transforms);
  let check: ImageUsageCheck;
  try {
    check = await checkUsage(env, projectId, fingerprint);
  } catch (error) {
    // Fail closed: a transformation that cannot be counted is never run.
    console.error(JSON.stringify({ event: 'image_usage_unavailable', projectId }), error);
    throw new ImagesError('Image usage metering is unavailable. Try again later.');
  }
  if (check.status === 'limited') {
    logImages('image_transformation_limited', { projectId });
    throw new ImagesError(IMAGES_LIMIT_MESSAGE);
  }

  const startedAt = Date.now();
  let bytes: Uint8Array;
  let contentType: string;
  try {
    let transformer: ImagesTransformer = images.input(streamOfChunks(chunks), request.inputOptions);
    for (const transform of request.transforms) {
      transformer = transformer.transform(transform);
    }
    const result = await transformer.output(request.output);
    contentType = result.contentType();
    bytes = new Uint8Array(await new Response(result.image()).arrayBuffer());
  } catch (error) {
    const code = isRecord(error) && typeof error.code === 'number' ? error.code : undefined;
    const message = error instanceof Error ? error.message : String(error);
    logImages('image_transformation_failed', { projectId, code, message });
    throw new ImagesError(
      code === undefined ? message : `Cloudflare Images error ${code}: ${message}`,
      code,
    );
  }
  if (check.status === 'ok') {
    waitUntil(
      usageCall(env, projectId, 'commit', fingerprint)
        .then((response) => response.body?.cancel())
        .catch((error: unknown) => {
          // A lost commit leaves the unit uncounted.
          console.error(JSON.stringify({ event: 'image_usage_commit_failed', projectId }), error);
        }),
    );
  }
  logImages('image_transformation', {
    projectId,
    counted: check.status === 'ok',
    bytes: bytes.byteLength,
    durationMs: Date.now() - startedAt,
  });
  return new ImageTransformationResult(bytes, contentType);
}

/**
 * Tenant Images binding on Void platforms: `input().transform().output()` and
 * `info()` of the native binding. Transformations count against the owner's
 * plan as Cloudflare bills them; `info()` is free. Hosted image storage is
 * not available.
 */
export class Images extends WorkerEntrypoint<Env, ImagesProps> {
  input(stream: unknown, options?: unknown): ImageTransformer {
    return new ImageTransformer(
      this.env,
      (promise) => this.ctx.waitUntil(promise),
      this.ctx.props?.projectId,
      stream,
      options,
    );
  }

  // oxlint-disable-next-line quality/no-unknown-returns -- Images owns the info response.
  async info(stream: unknown, options?: unknown): Promise<unknown> {
    projectIdentity(this.ctx.props?.projectId);
    if (!this.env.IMAGES) {
      throw new ImagesError('This Void platform does not enable Cloudflare Images.');
    }
    if (options !== undefined && !isRecord(options)) {
      throw new ImagesError('Image input options must be an object.');
    }
    return this.env.IMAGES.info(streamOfChunks(await readInput(stream)), options);
  }
}
