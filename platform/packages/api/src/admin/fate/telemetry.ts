import { dataView, FateRequestError, resolveSourceById } from '@nkzw/fate/server';
import type { Entity, SourceDefinition, SourceInput, SourceRegistry } from '@nkzw/fate/server';
import type { Context } from 'hono';
import {
  is,
  maxLength,
  maxValue,
  minValue,
  nonEmpty,
  number,
  object,
  parse,
  pipe,
  safeInteger,
  string,
  tuple,
} from 'valibot';
import type { GenericSchema, InferOutput } from 'valibot';
import { isTerminalBuildStatus } from '../../build-status.ts';
import { getBuild } from '../../db.ts';
import type { ApiEnv } from '../../env.ts';
import { buildLogs } from '../../operator/build-operations.ts';
import { OperatorError } from '../../operator/common.ts';
import { deploymentLogs } from '../../operator/deployment-operations.ts';

type AdminContext = Context<ApiEnv>;
type BuildLogRecord = Awaited<ReturnType<typeof buildLogs>> & { id: string };
type BuildStatusRecord = { id: string; status: string; terminal: boolean };
type DeploymentLogRecord = Awaited<ReturnType<typeof deploymentLogs>> & { id: string };

const buildLogsDataView = dataView<BuildLogRecord>('AdminBuildLogs')({
  id: true,
  lines: true,
  lastSeq: true,
  status: true,
  terminal: true,
  logsComplete: true,
});
const buildStatusDataView = dataView<BuildStatusRecord>('AdminBuildStatus')({
  id: true,
  status: true,
  terminal: true,
});
const deploymentLogsDataView = dataView<DeploymentLogRecord>('AdminDeploymentLogs')({
  id: true,
  data: true,
  runtimeLogs: true,
});

export type AdminBuildLogs = Entity<typeof buildLogsDataView, 'AdminBuildLogs'>;
export type AdminBuildStatus = Entity<typeof buildStatusDataView, 'AdminBuildStatus'>;
export type AdminDeploymentLogs = Entity<typeof deploymentLogsDataView, 'AdminDeploymentLogs'>;

const buildLogSource: SourceDefinition<BuildLogRecord> = { id: 'id', view: buildLogsDataView };
const buildStatusSource: SourceDefinition<BuildStatusRecord> = {
  id: 'id',
  view: buildStatusDataView,
};
const deploymentLogSource: SourceDefinition<DeploymentLogRecord> = {
  id: 'id',
  view: deploymentLogsDataView,
};

const resourceId = pipe(string(), nonEmpty(), maxLength(256));
const cursor = pipe(number(), safeInteger(), minValue(0));
const logLimit = pipe(number(), safeInteger(), minValue(1), maxValue(500));
const buildLogsArgs = object({ id: resourceId, since: cursor });
const buildStatusArgs = object({ id: resourceId });
const deploymentLogsArgs = object({ id: resourceId, since: string(), limit: logLimit });

type Query<Schema extends GenericSchema> = {
  ctx: AdminContext;
  input: SourceInput & { args: InferOutput<Schema> };
};

// Direct by-ID reads bypass the query's args schema. Validate the stored key shape too.
const buildKey = tuple([resourceId, cursor]);
const deploymentKey = tuple([resourceId, string(), logLimit]);
function decodeKey<Schema extends GenericSchema>(id: string, schema: Schema): InferOutput<Schema> {
  try {
    return parse(schema, JSON.parse(id));
  } catch {
    throw new FateRequestError('BAD_REQUEST', 'Invalid admin log request.');
  }
}

function translateOperatorError(error: unknown): never {
  if (error instanceof OperatorError) {
    throw new FateRequestError(error.status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', error.message, {
      status: error.status,
    });
  }
  throw error;
}

export const telemetryRegistry: SourceRegistry<AdminContext> = new Map();
telemetryRegistry.set(buildLogSource, {
  byIds: async ({ ctx, ids }) =>
    Promise.all(
      ids.map(async (key) => {
        const [id, since] = decodeKey(key, buildKey);
        try {
          return { id: key, ...(await buildLogs(ctx.get('db'), ctx.env, id, since)) };
        } catch (error) {
          translateOperatorError(error);
        }
      }),
    ),
});
telemetryRegistry.set(buildStatusSource, {
  byIds: async ({ ctx, ids }) =>
    Promise.all(
      ids.map(async (id) => {
        if (!is(resourceId, id)) {
          throw new FateRequestError('BAD_REQUEST', 'A valid admin resource ID is required.');
        }
        const build = await getBuild(ctx.get('db'), id);
        if (!build) {
          throw new FateRequestError('NOT_FOUND', 'Build not found.');
        }
        return { id, status: build.status, terminal: isTerminalBuildStatus(build.status) };
      }),
    ),
});
telemetryRegistry.set(deploymentLogSource, {
  byIds: async ({ ctx, ids }) =>
    Promise.all(
      ids.map(async (key) => {
        const [id, since, limit] = decodeKey(key, deploymentKey);
        try {
          return {
            id: key,
            ...(await deploymentLogs(ctx.get('db'), ctx.env, id, {
              since,
              limit,
              order: 'newest-first',
            })),
          };
        } catch (error) {
          translateOperatorError(error);
        }
      }),
    ),
});

export const telemetrySources = new Map<string, SourceDefinition>([
  ['AdminBuildLogs', buildLogSource],
  ['AdminBuildStatus', buildStatusSource],
  ['AdminDeploymentLogs', deploymentLogSource],
]);

export const telemetryRoot = {
  buildLogs: buildLogsDataView,
  buildStatus: buildStatusDataView,
  deploymentLogs: deploymentLogsDataView,
};

export const telemetryQueries = {
  buildLogs: {
    args: buildLogsArgs,
    resolve: ({ ctx, input }: Query<typeof buildLogsArgs>) =>
      resolveSourceById({
        ctx,
        id: JSON.stringify([input.args.id, input.args.since]),
        input,
        registry: telemetryRegistry,
        source: buildLogSource,
      }),
  },
  buildStatus: {
    args: buildStatusArgs,
    resolve: ({ ctx, input }: Query<typeof buildStatusArgs>) =>
      resolveSourceById({
        ctx,
        id: input.args.id,
        input,
        registry: telemetryRegistry,
        source: buildStatusSource,
      }),
  },
  deploymentLogs: {
    args: deploymentLogsArgs,
    resolve: ({ ctx, input }: Query<typeof deploymentLogsArgs>) =>
      resolveSourceById({
        ctx,
        id: JSON.stringify([input.args.id, input.args.since, input.args.limit]),
        input,
        registry: telemetryRegistry,
        source: deploymentLogSource,
      }),
  },
};
