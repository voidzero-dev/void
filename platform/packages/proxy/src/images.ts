import { isRecord } from '@void/deploy-core';
import { isProjectId } from '@voidcloud/api/id';
import { deriveProxyInternalAuth, PROXY_INTERNAL_AUTH_HEADER } from '@voidcloud/api/proxy-token';
import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';
import { PLATFORM_DISABLED_KEY, PLATFORM_DISABLED_VALUE } from './platform-lifecycle.ts';
import type { Env, ImagesTransformer } from './types.ts';

/**
 * Identity the API sets on a tenant's Images service binding. Cloudflare
 * fixes `props` at upload time, so tenant code cannot claim another project.
 */
export type ImagesProps = Readonly<{ projectId: string }>;

/** Next.js's default `maximumResponseBody`; the endpoint never sends more. */
export const IMAGES_INPUT_MAX_BYTES = 50 * 1024 * 1024;
/** Transformations chained on one input. */
const MAX_TRANSFORMS = 8;
const MAX_TRANSFORM_OPTIONS_BYTES = 4096;
/** Bounds each call to the API's usage counter. */
const USAGE_DEADLINE_MS = 5000;

export const IMAGES_DRAW_UNAVAILABLE =
  'Image overlays (draw()) are not available on Void platform deploys. Deploy with `void deploy --platform cloudflare` to use your own Images binding.';
export const IMAGES_LIMIT_MESSAGE =
  'The image transformation limit of this Void platform plan is reached for this month.';

type Reservation =
  | { status: 'counted'; month: string; userId: string }
  | { status: 'reserved'; month: string; userId: string }
  | { status: 'limited'; month: string; userId: string; retryAt: string };

function isReservation(value: unknown): value is Reservation {
  return (
    isRecord(value) &&
    (value.status === 'counted' || value.status === 'reserved' || value.status === 'limited') &&
    typeof value.month === 'string' &&
    typeof value.userId === 'string' &&
    (value.status !== 'limited' || typeof value.retryAt === 'string')
  );
}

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

/** Keys sorted at every level, so equal parameters always hash alike. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * What Cloudflare Images bills once per month: the source bytes and the
 * transformation parameters. Output format and quality are not part of it.
 */
export async function imageFingerprint(
  bytes: Uint8Array,
  transforms: ReadonlyArray<Record<string, unknown>>,
): Promise<string> {
  const prefix = new TextEncoder().encode(`void-image-v1\n${canonicalJson(transforms)}\n`);
  const input = new Uint8Array(prefix.byteLength + bytes.byteLength);
  input.set(prefix);
  input.set(bytes, prefix.byteLength);
  const digest = await crypto.subtle.digest('SHA-256', input);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function readInput(stream: unknown): Promise<Uint8Array> {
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
        break;
      }
      if (!(value instanceof Uint8Array)) {
        throw new ImagesError('Images input must be a stream of bytes.');
      }
      size += value.byteLength;
      if (size > IMAGES_INPUT_MAX_BYTES) {
        throw new ImagesError('Images input must not exceed 50 MiB.');
      }
      chunks.push(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice());
      controller.close();
    },
  });
}

async function usageCall(
  env: Env,
  projectId: string,
  action: 'reserve' | 'commit' | 'release',
  body: Record<string, unknown>,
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
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(USAGE_DEADLINE_MS),
  });
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`image usage ${action} failed with HTTP ${response.status}`);
  }
  return response;
}

async function reserveUsage(
  env: Env,
  projectId: string,
  body: { fingerprint: string; reservationId: string },
): Promise<Reservation> {
  const reservation: unknown = await (await usageCall(env, projectId, 'reserve', body)).json();
  if (!isReservation(reservation)) {
    throw new Error('image usage reserve returned an invalid response');
  }
  return reservation;
}

function logImages(event: string, data: Record<string, unknown>): void {
  console.log(JSON.stringify({ event, ...data }));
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
    return streamOf(this.#bytes);
  }
  contentType(): string {
    return this.#contentType;
  }
  response(): Response {
    return new Response(this.#bytes, { headers: { 'content-type': this.#contentType } });
  }
}

/**
 * One input and its transformations. Nothing reaches Cloudflare Images until
 * `output()`, which counts the transformation for the project's account.
 */
export class ImageTransformer extends RpcTarget {
  readonly #env: Env;
  readonly #waitUntil: (promise: Promise<unknown>) => void;
  readonly #projectId: unknown;
  readonly #input: Promise<Uint8Array>;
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
    this.#input = readInput(stream);
    // An unread rejection is reported by output(); keep it from surfacing as unhandled.
    this.#input.catch(() => {});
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

  async output(options: unknown): Promise<ImageTransformationResult> {
    return transformImage(this.#env, this.#waitUntil, {
      projectId: this.#projectId,
      input: await this.#input,
      inputOptions: this.#inputOptions,
      transforms: this.#transforms,
      output: options,
    });
  }
}

/**
 * Run one transformation for a project with the platform's Images binding.
 * A fingerprint already counted this month adds no unit; a new one is refused
 * once the owner's plan limit is reached.
 */
export async function transformImage(
  env: Env,
  waitUntil: (promise: Promise<unknown>) => void,
  request: {
    projectId: unknown;
    input: Uint8Array;
    inputOptions: unknown;
    transforms: ReadonlyArray<Record<string, unknown>>;
    output: unknown;
  },
): Promise<ImageTransformationResult> {
  const { projectId } = request;
  if (typeof projectId !== 'string' || !isProjectId(projectId)) {
    throw new ImagesError('This Images binding has no valid project identity.');
  }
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

  const fingerprint = await imageFingerprint(request.input, request.transforms);
  const reservationId = crypto.randomUUID();
  let reservation: Reservation;
  try {
    reservation = await reserveUsage(env, projectId, { fingerprint, reservationId });
  } catch (error) {
    // Fail closed: a transformation that cannot be counted is never run.
    console.error(JSON.stringify({ event: 'image_usage_unavailable', projectId }), error);
    throw new ImagesError('Image usage metering is unavailable. Try again later.');
  }
  if (reservation.status === 'limited') {
    logImages('image_transformation_limited', { projectId, retryAt: reservation.retryAt });
    throw new ImagesError(IMAGES_LIMIT_MESSAGE);
  }

  const settle = (action: 'commit' | 'release') =>
    reservation.status === 'reserved'
      ? usageCall(env, projectId, action, {
          fingerprint,
          reservationId,
          month: reservation.month,
          userId: reservation.userId,
        })
          .then((response) => response.body?.cancel())
          .catch((error: unknown) => {
            // An unsettled reservation lapses; a lost commit leaves the unit uncounted.
            console.error(
              JSON.stringify({ event: `image_usage_${action}_failed`, projectId }),
              error,
            );
          })
      : Promise.resolve();

  const startedAt = Date.now();
  let bytes: Uint8Array;
  let contentType: string;
  try {
    let transformer: ImagesTransformer = images.input(
      streamOf(request.input),
      request.inputOptions,
    );
    for (const transform of request.transforms) {
      transformer = transformer.transform(transform);
    }
    const result = await transformer.output(request.output);
    contentType = result.contentType();
    bytes = new Uint8Array(await new Response(result.image()).arrayBuffer());
  } catch (error) {
    waitUntil(settle('release'));
    const code = isRecord(error) && typeof error.code === 'number' ? error.code : undefined;
    const message = error instanceof Error ? error.message : String(error);
    logImages('image_transformation_failed', { projectId, code, message });
    throw new ImagesError(
      code === undefined ? message : `Cloudflare Images error ${code}: ${message}`,
      code,
    );
  }
  waitUntil(settle('commit'));
  logImages('image_transformation', {
    projectId,
    counted: reservation.status === 'reserved',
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
    const projectId = this.ctx.props?.projectId;
    if (typeof projectId !== 'string' || !isProjectId(projectId)) {
      throw new ImagesError('This Images binding has no valid project identity.');
    }
    if (!this.env.IMAGES) {
      throw new ImagesError('This Void platform does not enable Cloudflare Images.');
    }
    if (options !== undefined && !isRecord(options)) {
      throw new ImagesError('Image input options must be an object.');
    }
    return this.env.IMAGES.info(streamOf(await readInput(stream)), options);
  }
}
