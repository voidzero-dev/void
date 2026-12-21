import { createHash } from 'node:crypto';
import { apiPath, CloudflareApiError } from '@void/deploy-cloudflare/api';
import type { CloudflareApi } from '@void/deploy-cloudflare/api';
import { eq, sql } from 'drizzle-orm';
import { platformCloudflareApi } from '../cloudflare-client.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { resources } from '../schema.ts';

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
type NamedPipelineObject = Readonly<{ id: string; name: string }>;

const objectName = (project: string, kind: PipelineObjectKind) => `${project}_${kind.slice(0, -1)}`;

function objectsPath(accountId: string, kind: PipelineObjectKind): string {
  return apiPath`/accounts/${accountId}/pipelines/v1/${kind}`;
}

function objectPath(accountId: string, kind: PipelineObjectKind, id: string): string {
  return apiPath`/accounts/${accountId}/pipelines/v1/${kind}/${id}`;
}

async function findPipelineObject(
  api: CloudflareApi,
  accountId: string,
  project: string,
  kind: PipelineObjectKind,
): Promise<string | undefined> {
  const name = objectName(project, kind);
  const found = await api.request<ReadonlyArray<NamedPipelineObject>>(
    'GET',
    objectsPath(accountId, kind),
    { query: { name } },
  );
  return found.find((object) => object.name === name)?.id;
}

function sinkCredentials({ accessKeyId, secretAccessKey }: PipelineStorageKey) {
  return { access_key_id: accessKeyId, secret_access_key: secretAccessKey };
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
    await api.request('POST', objectsPath(accountId, kind), {
      json: { name: objectName(project, kind), ...body },
    });
  } catch (error) {
    if (!(error instanceof CloudflareApiError)) {
      throw error;
    }
    const refused = `This Void platform could not create the project’s pipeline: ${error.message.replace(/\.$/, '')}.`;
    if (isRefusedStorageKey(error)) {
      throw new Error(
        `${refused} Cloudflare writes its files with the platform’s R2 credentials, so the platform needs an R2 key that opens every bucket in the account, not only its assets bucket. Ask the platform’s administrator to replace the key: https://void.cloud/guide/platform/installation/credentials#r2-upload-credentials`,
        { cause: error },
      );
    }
    throw new Error(
      `${refused} Each project that uses one takes a stream, a sink and a pipeline, and a Cloudflare account can have 20 of each. If all are in use, ask the platform’s administrator to delete a project that no longer needs one, or to request a higher limit from Cloudflare.`,
      { cause: error },
    );
  }
}

/** An app sends whatever records it likes, so both ends take any JSON. */
const RECORD_FORMAT = { type: 'json', unstructured: true };

export async function pipelineStreamExists(
  { accountId, apiToken }: CloudflareAccount,
  project: string,
): Promise<boolean> {
  const api = platformCloudflareApi(apiToken);
  return (await findPipelineObject(api, accountId, project, 'streams')) !== undefined;
}

export function createPipelineStream(
  { accountId, apiToken }: CloudflareAccount,
  project: string,
): Promise<void> {
  return createPipelineObject(platformCloudflareApi(apiToken), accountId, project, 'streams', {
    format: RECORD_FORMAT,
    http: { enabled: false, authentication: false },
    worker_binding: { enabled: true },
  });
}

/** Creates the sink and pipeline a stream lacks. Returns the ID of the stream, which a Worker binds. */
export async function finishProjectPipeline(
  { accountId, apiToken }: CloudflareAccount,
  project: string,
  storage: PipelineStorage,
): Promise<Readonly<{ stream: string }>> {
  const api = platformCloudflareApi(apiToken);
  if ((await findPipelineObject(api, accountId, project, 'sinks')) === undefined) {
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
  if ((await findPipelineObject(api, accountId, project, 'pipelines')) === undefined) {
    await createPipelineObject(api, accountId, project, 'pipelines', {
      sql: `INSERT INTO ${objectName(project, 'sinks')} SELECT * FROM ${objectName(project, 'streams')}`,
    });
  }
  // Looked up last: Cloudflare has now accepted a pipeline that reads it, so it can be found.
  const stream = await findPipelineObject(api, accountId, project, 'streams');
  if (stream === undefined) {
    throw new Error('Cloudflare did not list the project’s pipeline stream. Deploy again.');
  }
  return { stream };
}

/** Deletes a project's pipeline, sink and stream, in the only order Cloudflare allows. */
export async function deleteProjectPipeline(
  { accountId, apiToken }: CloudflareAccount,
  project: string,
): Promise<void> {
  const api = platformCloudflareApi(apiToken);
  for (const kind of ['pipelines', 'sinks', 'streams'] as const) {
    const id = await findPipelineObject(api, accountId, project, kind);
    if (id !== undefined) {
      await api.request('DELETE', objectPath(accountId, kind, id));
    }
  }
}

/**
 * Gives every project's sink the platform's current R2 key. A sink keeps the key it was created
 * with, so files would stop when an administrator replaces it. Each row remembers which key its
 * sink has, by a hash, so a run with nothing to do only reads the database.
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
  // Cloudflare keeps the ID when a key is rolled, so the secret has to count.
  const storageKey = createHash('sha256')
    .update(`${key.accessKeyId}:${key.secretAccessKey}`)
    .digest('hex')
    .slice(0, 16);
  const stale = await db
    .select({ id: resources.id, projectId: resources.project_id })
    .from(resources)
    .where(
      sql`${resources.type} = 'pipeline' AND ${resources.metadata}->>'storageKey' IS DISTINCT FROM ${storageKey}`,
    );
  const api = platformCloudflareApi(env.CF_API_TOKEN);
  for (const { id, projectId } of stale) {
    try {
      const sink = await findPipelineObject(api, env.CF_ACCOUNT_ID, projectId, 'sinks');
      if (sink !== undefined) {
        await api.request('PATCH', objectPath(env.CF_ACCOUNT_ID, 'sinks', sink), {
          json: { config: { credentials: sinkCredentials(key) } },
        });
      }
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
