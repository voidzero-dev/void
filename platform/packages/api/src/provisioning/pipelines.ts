import { createHash } from 'node:crypto';
import { apiPath, CloudflareApiError } from '@void/deploy-cloudflare/api';
import type { CloudflareApi } from '@void/deploy-cloudflare/api';
import { eq, sql } from 'drizzle-orm';
import { platformCloudflareApi } from '../cloudflare-client.ts';
import { getActivatedDeployments } from '../db.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { resources } from '../schema.ts';
import type { DeployManifest, Resource } from '../types.ts';
import { ignoreMissingCloudflareObject } from './cloudflare-api.ts';

/**
 * A project's pipeline is three Cloudflare objects: the Worker sends events to the stream, and the
 * pipeline copies them to the sink, which writes files to the project's own R2 bucket. All three
 * are named after the project, so a deploy that stopped halfway is picked up by the next one.
 */
const PIPELINE_FILES_PATH = 'pipelines';
/** One folder per day, so an app can list a day's files. */
const PIPELINE_FILES_BY_DAY = '%Y/%m/%d';

/** The platform's R2 key. Cloudflare needs one to write a sink's files, and never returns it. */
export type PipelineStorageKey = Readonly<{ accessKeyId: string; secretAccessKey: string }>;

/** Where a project's pipeline writes its files, and the key Cloudflare writes them with. */
export type PipelineStorage = PipelineStorageKey & Readonly<{ bucket: string }>;

type CloudflareAccount = Readonly<{ accountId: string; apiToken: string }>;
type PipelineObjectKind = 'streams' | 'sinks' | 'pipelines';
/** Only a sink has a `config`. */
type NamedPipelineObject = Readonly<{ id: string; name: string; config?: { bucket?: string } }>;

const objectName = (project: string, kind: PipelineObjectKind) => `${project}_${kind.slice(0, -1)}`;

function objectsPath(accountId: string, kind: PipelineObjectKind): string {
  return apiPath`/accounts/${accountId}/pipelines/v1/${kind}`;
}

function objectPath(accountId: string, kind: PipelineObjectKind, id: string): string {
  return apiPath`/accounts/${accountId}/pipelines/v1/${kind}/${id}`;
}

/** Names the permission a token lacks. Cloudflare only says that it refused the token. */
async function withPipelinesPermission<T>(ask: () => Promise<T>): Promise<T> {
  try {
    return await ask();
  } catch (error) {
    if (error instanceof CloudflareApiError && error.status === 403) {
      throw new Error(
        `Cloudflare refused this Void platform’s token for Pipelines: ${error.message.replace(/\.$/, '')}. Ask the platform’s administrator to give its runtime token Account → Pipelines → Write.`,
        { cause: error },
      );
    }
    throw error;
  }
}

async function findPipelineObject(
  api: CloudflareApi,
  accountId: string,
  project: string,
  kind: PipelineObjectKind,
): Promise<NamedPipelineObject | undefined> {
  const name = objectName(project, kind);
  const found = await withPipelinesPermission(() =>
    api.request<ReadonlyArray<NamedPipelineObject>>('GET', objectsPath(accountId, kind), {
      query: { name },
    }),
  );
  return found.find((object) => object.name === name);
}

function sinkCredentials({ accessKeyId, secretAccessKey }: PipelineStorageKey) {
  return { access_key_id: accessKeyId, secret_access_key: secretAccessKey };
}

/** Tells keys apart without storing one. Rolling a key keeps its ID, so the secret has to count. */
function storageKeyHash({ accessKeyId, secretAccessKey }: PipelineStorageKey): string {
  return createHash('sha256')
    .update(`${accessKeyId}:${secretAccessKey}`)
    .digest('hex')
    .slice(0, 16);
}

/** Cloudflare tries a sink's key on its bucket at once. The code covers any invalid sink. */
function isRefusedStorageKey(error: CloudflareApiError): boolean {
  return error.code === 1012 && error.message.includes('could not authenticate');
}

async function createPipelineObject(
  api: CloudflareApi,
  accountId: string,
  project: string,
  kind: PipelineObjectKind,
  body: Record<string, unknown>,
): Promise<void> {
  try {
    await withPipelinesPermission(() =>
      api.request('POST', objectsPath(accountId, kind), {
        json: { name: objectName(project, kind), ...body },
      }),
    );
  } catch (error) {
    if (!(error instanceof CloudflareApiError)) {
      throw error;
    }
    const advice = isRefusedStorageKey(error)
      ? 'Cloudflare writes its files with the platform’s R2 credentials, so the platform needs an R2 key that opens every bucket in the account, not only its assets bucket. Ask the platform’s administrator to replace the key: https://void.cloud/guide/platform/installation/credentials#r2-upload-credentials'
      : 'Each project that uses one takes a stream, a sink and a pipeline, and a Cloudflare account can have 20 of each. If all are in use, ask the platform’s administrator to delete a project that no longer needs one, or to request a higher limit from Cloudflare.';
    throw new Error(
      `This Void platform could not create the project’s pipeline: ${error.message.replace(/\.$/, '')}. ${advice}`,
      { cause: error },
    );
  }
}

/** An app sends whatever records it likes, so both ends take any JSON. */
const RECORD_FORMAT = { type: 'json', unstructured: true };

/** Whether Cloudflare still has the three parts as the project's row describes them. */
export async function isPipelineComplete(
  { accountId, apiToken }: CloudflareAccount,
  project: string,
  { stream, bucket }: Resource['metadata'],
): Promise<boolean> {
  const api = platformCloudflareApi(apiToken);
  const [streams, sinks, pipelines] = await Promise.all(
    (['streams', 'sinks', 'pipelines'] as const).map((kind) =>
      findPipelineObject(api, accountId, project, kind),
    ),
  );
  return streams?.id === stream && sinks?.config?.bucket === bucket && pipelines !== undefined;
}

export async function ensurePipelineStream(
  { accountId, apiToken }: CloudflareAccount,
  project: string,
): Promise<void> {
  const api = platformCloudflareApi(apiToken);
  if (!(await findPipelineObject(api, accountId, project, 'streams'))) {
    await createPipelineObject(api, accountId, project, 'streams', {
      format: RECORD_FORMAT,
      http: { enabled: false, authentication: false },
      worker_binding: { enabled: true },
    });
  }
}

/**
 * The storage binding whose bucket the project's pipeline writes to. Cloudflare can't move a sink to
 * another bucket. Recreating it could lose events it has read but not written, and would move the
 * files away from the live app before this deploy replaces it, so another bucket stops the deploy.
 * Until an app with the pipeline has been live, nothing was sent and the sink can be made again.
 */
export async function pipelineStorageBinding(
  db: Db,
  projectId: string,
  existing: ReadonlyArray<Resource>,
  storage: ReadonlyArray<Readonly<{ name: string; bucket: string }>>,
): Promise<string | undefined> {
  const bucket = existing.find((row) => row.type === 'pipeline')?.metadata.bucket;
  const kept = storage.find((binding) => binding.bucket === bucket);
  if (bucket === undefined || kept) {
    return (kept ?? storage[0])?.name;
  }
  const wasLive = (await getActivatedDeployments(db, projectId)).some(
    ({ manifest }) => manifest && (JSON.parse(manifest) as DeployManifest).bindings.pipeline,
  );
  if (wasLive) {
    const current = existing.find((row) => row.type === 'r2' && row.cf_id === bucket)?.binding_name;
    throw new Error(
      `This project’s pipeline writes its files to the storage bound as ${current}, and this app binds ${storage.map(({ name }) => name).join(', ')} instead, which is separate storage. Cloudflare can’t move a pipeline. Set \`inference.bindings.storage\` back to '${current}' in void.config.ts, or remove the pipeline from this app.`,
    );
  }
  return storage[0]?.name;
}

/** Creates the sink and pipeline a stream lacks. Returns what the project's row has to remember. */
export async function finishProjectPipeline(
  { accountId, apiToken }: CloudflareAccount,
  project: string,
  storage: PipelineStorage,
): Promise<Readonly<Record<string, string>>> {
  const api = platformCloudflareApi(apiToken);
  let sink = await findPipelineObject(api, accountId, project, 'sinks');
  if (sink && sink.config?.bucket !== storage.bucket) {
    // Left by a deploy that never went live, so no app has sent events yet.
    await deletePipelineObjects(api, accountId, project, ['pipelines', 'sinks']);
    sink = undefined;
  }
  const pipeline = await findPipelineObject(api, accountId, project, 'pipelines');
  if (sink) {
    // Its key may have been replaced since.
    await replaceStorageKey(api, accountId, storage, sink, pipeline);
  } else {
    await createPipelineObject(api, accountId, project, 'sinks', {
      type: 'r2',
      format: RECORD_FORMAT,
      schema: { fields: [{ name: 'value', type: 'json', required: true }] },
      config: {
        account_id: accountId,
        bucket: storage.bucket,
        path: PIPELINE_FILES_PATH,
        partitioning: { time_pattern: PIPELINE_FILES_BY_DAY },
        credentials: sinkCredentials(storage),
      },
    });
  }
  if (!pipeline) {
    await createPipelineObject(api, accountId, project, 'pipelines', {
      sql: `INSERT INTO ${objectName(project, 'sinks')} SELECT * FROM ${objectName(project, 'streams')}`,
    });
  }
  // Looked up last: Cloudflare has now accepted a pipeline that reads it, so it can be found.
  const stream = await findPipelineObject(api, accountId, project, 'streams');
  if (!stream) {
    throw new Error('Cloudflare did not list the project’s pipeline stream. Deploy again.');
  }
  return {
    stream: stream.id,
    bucket: storage.bucket,
    storageKey: storageKeyHash(storage),
  };
}

/** A pipeline keeps using its sink as it was until it's told to update. */
async function replaceStorageKey(
  api: CloudflareApi,
  accountId: string,
  key: PipelineStorageKey,
  sink: NamedPipelineObject,
  pipeline: NamedPipelineObject | undefined,
): Promise<void> {
  await api.request('PATCH', objectPath(accountId, 'sinks', sink.id), {
    json: { config: { credentials: sinkCredentials(key) } },
  });
  if (pipeline) {
    await api.request('POST', `${objectPath(accountId, 'pipelines', pipeline.id)}/update_tables`);
  }
}

async function deletePipelineObjects(
  api: CloudflareApi,
  accountId: string,
  project: string,
  kinds: ReadonlyArray<PipelineObjectKind>,
): Promise<void> {
  for (const kind of kinds) {
    const object = await findPipelineObject(api, accountId, project, kind);
    if (object) {
      // One that is already gone must not keep the rest from being deleted.
      await ignoreMissingCloudflareObject(async () => {
        await api.request('DELETE', objectPath(accountId, kind, object.id));
      });
    }
  }
}

/** Deletes a project's pipeline, sink and stream, in the only order Cloudflare allows. */
export async function deleteProjectPipeline(
  { accountId, apiToken }: CloudflareAccount,
  project: string,
): Promise<void> {
  await deletePipelineObjects(platformCloudflareApi(apiToken), accountId, project, [
    'pipelines',
    'sinks',
    'streams',
  ]);
}

/** Commit this before changing Cloudflare so a lost reply leaves the key unknown. */
export async function forgetPipelineStorageKey(db: Db, id: string): Promise<void> {
  await db
    .update(resources)
    .set({ metadata: sql`${resources.metadata} - 'storageKey'` })
    .where(eq(resources.id, id));
}

/**
 * Gives every project's sink the platform's current R2 key. A sink keeps the key it was created
 * with, so files would stop when an administrator replaces the key. Each row holds a hash of the key
 * that sink and pipeline are known to use, so a run with nothing to do only reads the database. The
 * hash is gone while they change: after a lost reply nobody knows which key they have, even if the
 * administrator restores the old one.
 */
export async function refreshPipelineStorageKeys(
  db: Db,
  env: Pick<
    ApiEnv['Bindings'],
    'CF_ACCOUNT_ID' | 'CF_API_TOKEN' | 'R2_ACCESS_KEY_ID' | 'R2_SECRET_ACCESS_KEY'
  >,
): Promise<void> {
  const key: PipelineStorageKey = {
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  };
  const storageKey = storageKeyHash(key);
  const stale = await db
    .select({ id: resources.id, projectId: resources.project_id })
    .from(resources)
    .where(
      sql`${resources.type} = 'pipeline' AND ${resources.metadata}->>'ready' = 'true' AND ${resources.metadata}->>'storageKey' IS DISTINCT FROM ${storageKey}`,
    );
  const api = platformCloudflareApi(env.CF_API_TOKEN);
  for (const { id, projectId } of stale) {
    try {
      const sink = await findPipelineObject(api, env.CF_ACCOUNT_ID, projectId, 'sinks');
      const pipeline = await findPipelineObject(api, env.CF_ACCOUNT_ID, projectId, 'pipelines');
      if (!sink || !pipeline) {
        throw new Error('Cloudflare no longer has the project’s sink or pipeline.');
      }
      await forgetPipelineStorageKey(db, id);
      await replaceStorageKey(api, env.CF_ACCOUNT_ID, key, sink, pipeline);
      await db
        .update(resources)
        .set({ metadata: sql`${resources.metadata} || ${JSON.stringify({ storageKey })}::jsonb` })
        .where(eq(resources.id, id));
    } catch (error) {
      // The next run tries again, and one project must not hold up the others.
      console.error('[scheduled] pipeline storage key refresh failed:', {
        projectId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
