import type { CloudflareApiMethod } from '@void/deploy-cloudflare/api';
import { FlagVariationRequiredError, setFlagValue } from '@void/deploy-cloudflare/flags';
import {
  FLAGS_BINDING,
  isFlagKey,
  isFlagValue,
  isWorkerManifestWithFlags,
} from '@void/deploy-core';
import type { FlagValue } from '@void/deploy-core';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { custom, object, optional, unknown } from 'valibot';
import { apiError, parseApiRequestBody } from '../api-error.ts';
import { capabilityMiddleware } from '../capabilities.ts';
import {
  DEFAULT_DISPATCH_NAMESPACE,
  MAX_SECRET_NAME_LENGTH,
  MAX_SECRET_VALUE_BYTES,
} from '../constants.ts';
import {
  deleteProjectSecret,
  getActiveDeployment,
  getDeployment,
  getResourceByBinding,
  listProjectSecretNames,
  upsertProjectSecret,
} from '../db.ts';
import type { Db } from '../db.ts';
import type { ApiEnv } from '../env.ts';
import { projectAccess } from '../middleware/project-access.ts';
import { getProjectDeploymentWorkerName } from '../naming.ts';
import { userActor } from '../project-audit.ts';
import { deleteWorkerSecret, encryptProjectSecret, putWorkerSecret } from '../project-secrets.ts';
import { cfFetch, flagshipAppUrl } from '../provisioning/cloudflare-api.ts';
import { setDurableObjectSecret } from '../provisioning/durable-objects.ts';
import { isReservedBindingName } from '../reserved-bindings.ts';
import type { DeployManifest, Project } from '../types.ts';
import { projectDeleting, requireProjectRouteCapability } from './project-access.ts';

/** The body of `PUT /projects/:id/flags/:key`. `replaceDefinition` is checked on its own below. */
const FlagValueRequest = object({
  value: custom<FlagValue>(isFlagValue),
  replaceDefinition: optional(unknown()),
});

function isValidSecretName(name: string): boolean {
  return /^[A-Z][A-Z0-9_]*$/.test(name);
}

function invalidSecretName(context: Context<ApiEnv>) {
  return apiError(
    context,
    400,
    'invalid_secret_name',
    'Secret names start with an uppercase letter and contain only A-Z, 0-9 and underscores.',
  );
}

async function withProjectConfiguration(
  context: Context<ApiEnv>,
  resource: 'secret' | 'flag',
  update: (db: Db, project: Project) => Promise<Response>,
): Promise<Response> {
  const projectId = context.get('projectAccess').project.id;
  return context.get('db').transaction(async (tx) => {
    // This is the same fence used to claim deploys/rollback leases and switch
    // routing. Hold it through live propagation, and reject in-flight work
    // before changing storage: a candidate may already have captured secrets.
    await tx.execute(sql`SELECT id FROM projects WHERE id = ${projectId} FOR UPDATE`);
    const access = await requireProjectRouteCapability(context, projectId, 'configure', tx);
    if (access instanceof Response) {
      return access;
    }
    const project = access.project;
    if (project.status === 'deleting') {
      return projectDeleting(context, 410);
    }
    const pending = await getActiveDeployment(tx, projectId);
    if (pending) {
      return apiError(
        context,
        409,
        'deployment_in_progress',
        `A deployment or rollback is in progress. Retry ${resource} changes when it completes.`,
        { deployment: pending.id },
      );
    }
    return update(tx, project);
  });
}

/** Give the live Worker and its Durable Object classes a changed secret, or remove it with `null`. */
async function updateLiveSecret(
  context: Context<ApiEnv>,
  db: Db,
  project: Project,
  name: string,
  value: string | null,
): Promise<Response> {
  const live = project.active_deployment_id
    ? await getDeployment(db, project.active_deployment_id)
    : null;
  if (live) {
    const dispatchNamespace = context.env.DISPATCH_NAMESPACE ?? DEFAULT_DISPATCH_NAMESPACE;
    const workerName = getProjectDeploymentWorkerName(project.slug, live.id);
    try {
      await (value === null
        ? deleteWorkerSecret(context.env, dispatchNamespace, workerName, name)
        : putWorkerSecret(context.env, dispatchNamespace, workerName, name, value));
      await setDurableObjectSecret(context.env, project.id, live, name, value);
    } catch (error) {
      return apiError(
        context,
        502,
        'secret_propagation_failed',
        `The secret was ${value === null ? 'deleted' : 'stored'}, but updating the live Worker failed. Redeploy to apply it.`,
        {
          name,
          liveUpdated: false,
          details: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }
  return context.json({ ok: true, name });
}

const app = new Hono<ApiEnv>()

  .get('/:id/secrets', projectAccess('configure'), async (context) => {
    const { project } = context.get('projectAccess');
    return context.json(await listProjectSecretNames(context.get('db'), project.id));
  })

  .put('/:id/secrets/:name', projectAccess('configure'), async (context) => {
    const access = context.get('projectAccess');
    const projectId = access.project.id;
    const secretName = context.req.param('name');
    if (!isValidSecretName(secretName)) {
      return invalidSecretName(context);
    }
    if (secretName.length > MAX_SECRET_NAME_LENGTH) {
      return apiError(
        context,
        400,
        'secret_name_too_long',
        `Secret names can be at most ${MAX_SECRET_NAME_LENGTH} characters.`,
      );
    }
    // Reject before we encrypt and persist. The deploy pipeline rejects the
    // same set, but only at the next deploy — far from the action that caused
    // it. DELETE deliberately stays unguarded so a row stored before this
    // guard existed can still be cleaned up.
    if (isReservedBindingName(secretName)) {
      return apiError(
        context,
        400,
        'reserved_binding_name',
        `${secretName} is reserved for a platform binding. Choose another secret name.`,
      );
    }

    type SecretValueInput = { value?: string };
    const body = await context.req.json<SecretValueInput>().catch<SecretValueInput>(() => ({}));
    if (typeof body.value !== 'string' || body.value.length === 0) {
      return apiError(context, 400, 'secret_value_required', 'A secret value is required.');
    }
    if (new TextEncoder().encode(body.value).byteLength > MAX_SECRET_VALUE_BYTES) {
      return apiError(
        context,
        400,
        'secret_value_too_large',
        `Secret values can be at most ${MAX_SECRET_VALUE_BYTES} bytes.`,
      );
    }

    const encrypted = await encryptProjectSecret(context.env, projectId, secretName, body.value);
    const value = body.value;
    return withProjectConfiguration(context, 'secret', async (db, project) => {
      const active = project.active_deployment_id
        ? await getDeployment(db, project.active_deployment_id)
        : null;
      if (active?.manifest) {
        const manifest = JSON.parse(active.manifest) as DeployManifest;
        if (secretName === FLAGS_BINDING && isWorkerManifestWithFlags(manifest)) {
          return apiError(
            context,
            400,
            'reserved_binding_name',
            'The active Worker uses FLAGS for feature flags.',
          );
        }
        // The secret would take the binding's place in the live Worker and its class Workers.
        if (
          manifest.durableObjects?.bindings.some(({ bindingName }) => bindingName === secretName)
        ) {
          return apiError(
            context,
            400,
            'reserved_binding_name',
            `The active Worker uses ${secretName} for a Durable Object. Choose another secret name.`,
          );
        }
      }

      await upsertProjectSecret(db, {
        projectId,
        name: secretName,
        ciphertext: encrypted.ciphertext,
        iv: encrypted.iv,
        keyVersion: encrypted.keyVersion,
        actor: userActor(context.get('user').id, access.role),
      });

      return updateLiveSecret(context, db, project, secretName, value);
    });
  })

  .put(
    '/:id/flags/:key',
    capabilityMiddleware('flagship'),
    projectAccess('configure'),
    async (context) => {
      const key = context.req.param('key');
      const invalidFlag = 'A valid flag key and flag value are required.';
      if (!isFlagKey(key)) {
        return apiError(context, 400, 'invalid_flag', invalidFlag);
      }
      const body = await parseApiRequestBody(
        context,
        FlagValueRequest,
        'invalid_flag',
        invalidFlag,
      );
      if (!body.success) {
        return body.response;
      }
      const { value, replaceDefinition } = body.output;
      if (replaceDefinition !== undefined && typeof replaceDefinition !== 'boolean') {
        return apiError(context, 400, 'invalid_request', 'replaceDefinition must be a boolean.');
      }
      return withProjectConfiguration(context, 'flag', async (db, project) => {
        const resource = await getResourceByBinding(db, project.id, 'flagship', FLAGS_BINDING);
        if (!resource) {
          return apiError(
            context,
            404,
            'flags_not_deployed',
            'Deploy a Worker that imports void/flags before setting a flag.',
          );
        }
        const base = flagshipAppUrl(context.env.CF_ACCOUNT_ID, resource.cf_id);
        try {
          await setFlagValue(
            // setFlagValue sends only a method and a JSON string body.
            (path, init) =>
              cfFetch(base + path, context.env.CF_API_TOKEN, {
                ...(init?.method ? { method: init.method as CloudflareApiMethod } : {}),
                ...(typeof init?.body === 'string' ? { body: init.body } : {}),
              }),
            key,
            value,
            { replaceDefinition },
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : 'The flag update failed.';
          return error instanceof FlagVariationRequiredError
            ? apiError(context, 409, 'flag_variation_required', message)
            : apiError(context, 502, 'flag_update_failed', message);
        }
        return context.json({ ok: true, key, value });
      });
    },
  )

  .delete('/:id/secrets/:name', projectAccess('configure'), async (context) => {
    const access = context.get('projectAccess');
    const projectId = access.project.id;
    const secretName = context.req.param('name');
    if (!isValidSecretName(secretName)) {
      return invalidSecretName(context);
    }

    return withProjectConfiguration(context, 'secret', async (db, project) => {
      await deleteProjectSecret(db, {
        projectId,
        name: secretName,
        actor: userActor(context.get('user').id, access.role),
      });

      return updateLiveSecret(context, db, project, secretName, null);
    });
  });

export default app;
