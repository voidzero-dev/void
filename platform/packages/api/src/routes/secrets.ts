import type { CloudflareApiMethod } from '@void/deploy-cloudflare/api';
import { FlagVariationRequiredError, setFlagValue } from '@void/deploy-cloudflare/flags';
import {
  FLAGS_BINDING,
  isFlagKey,
  isFlagValue,
  isWorkerManifestWithFlags,
  isRecord,
} from '@void/deploy-core';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Context } from 'hono';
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
import { getProjectDeploymentWorkerName } from '../naming.ts';
import { userActor } from '../project-audit.ts';
import { deleteWorkerSecret, encryptProjectSecret, putWorkerSecret } from '../project-secrets.ts';
import { cfFetch, flagshipAppUrl } from '../provisioning/cloudflare-api.ts';
import { isReservedBindingName } from '../reserved-bindings.ts';
import type { Project } from '../types.ts';
import { requireProjectRouteCapability } from './project-access.ts';

function isValidSecretName(name: string): boolean {
  return /^[A-Z][A-Z0-9_]*$/.test(name);
}

async function withProjectConfiguration(
  context: Context<ApiEnv>,
  resource: 'secret' | 'flag',
  update: (db: Db, project: Project) => Promise<Response>,
): Promise<Response> {
  const projectId = context.req.param('id');
  if (!projectId) {
    return context.json({ error: 'Project not found' }, 404);
  }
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
      return context.json({ error: 'project is being deleted' }, 410);
    }
    const pending = await getActiveDeployment(tx, projectId);
    if (pending) {
      return context.json(
        {
          error: `deployment or rollback in progress; retry ${resource} changes when it completes`,
          deployment: pending.id,
        },
        409,
      );
    }
    return update(tx, project);
  });
}

const app = new Hono<ApiEnv>()

  .get('/:id/secrets', async (context) => {
    const projectId = context.req.param('id');
    const access = await requireProjectRouteCapability(context, projectId, 'configure');
    if (access instanceof Response) {
      return access;
    }

    return context.json(await listProjectSecretNames(context.get('db'), projectId));
  })

  .put('/:id/secrets/:name', async (context) => {
    const projectId = context.req.param('id');
    const secretName = context.req.param('name');
    if (!isValidSecretName(secretName)) {
      return context.json({ error: 'invalid secret name' }, 400);
    }
    if (secretName.length > MAX_SECRET_NAME_LENGTH) {
      return context.json({ error: 'secret name too long' }, 400);
    }
    // Reject before we encrypt and persist. The deploy pipeline rejects the
    // same set, but only at the next deploy — far from the action that caused
    // it. DELETE deliberately stays unguarded so a row stored before this
    // guard existed can still be cleaned up.
    if (isReservedBindingName(secretName)) {
      return context.json({ error: 'reserved binding name' }, 400);
    }

    const access = await requireProjectRouteCapability(context, projectId, 'configure');
    if (access instanceof Response) {
      return access;
    }

    type SecretValueInput = { value?: string };
    const body = await context.req.json<SecretValueInput>().catch<SecretValueInput>(() => ({}));
    if (typeof body.value !== 'string' || body.value.length === 0) {
      return context.json({ error: 'value is required' }, 400);
    }
    if (new TextEncoder().encode(body.value).byteLength > MAX_SECRET_VALUE_BYTES) {
      return context.json({ error: 'secret value too large' }, 400);
    }

    const encrypted = await encryptProjectSecret(context.env, projectId, secretName, body.value);
    const value = body.value;
    return withProjectConfiguration(context, 'secret', async (db, project) => {
      if (secretName === FLAGS_BINDING && project.active_deployment_id) {
        const active = await getDeployment(db, project.active_deployment_id);
        if (active?.manifest && isWorkerManifestWithFlags(JSON.parse(active.manifest))) {
          return context.json({ error: 'The active Worker uses FLAGS for feature flags.' }, 400);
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

      if (project.active_deployment_id) {
        const dispatchNamespace = context.env.DISPATCH_NAMESPACE ?? DEFAULT_DISPATCH_NAMESPACE;
        const workerName = getProjectDeploymentWorkerName(
          project.slug,
          project.active_deployment_id,
        );
        try {
          await putWorkerSecret(context.env, dispatchNamespace, workerName, secretName, value);
        } catch (error) {
          return context.json(
            {
              error: 'secret stored but live propagation failed',
              name: secretName,
              liveUpdated: false,
              details: error instanceof Error ? error.message : String(error),
            },
            502,
          );
        }
      }

      return context.json({ ok: true, name: secretName });
    });
  })

  .put('/:id/flags/:key', capabilityMiddleware('flagship'), async (context) => {
    const key = context.req.param('key');
    const body: unknown = await context.req.json().catch(() => null);
    if (!isFlagKey(key) || !isRecord(body) || !isFlagValue(body.value)) {
      return context.json({ error: 'A valid flag key and flag value are required.' }, 400);
    }
    const { value, replaceDefinition } = body;
    if (replaceDefinition !== undefined && typeof replaceDefinition !== 'boolean') {
      return context.json({ error: 'replaceDefinition must be a boolean.' }, 400);
    }
    return withProjectConfiguration(context, 'flag', async (db, project) => {
      const resource = await getResourceByBinding(db, project.id, 'flagship', FLAGS_BINDING);
      if (!resource) {
        return context.json(
          { error: 'Deploy a Worker that imports void/flags before setting a flag.' },
          404,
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
        return context.json(
          { error: error instanceof Error ? error.message : 'Flag update failed' },
          error instanceof FlagVariationRequiredError ? 409 : 502,
        );
      }
      return context.json({ ok: true, key, value });
    });
  })

  .delete('/:id/secrets/:name', async (context) => {
    const projectId = context.req.param('id');
    const secretName = context.req.param('name');
    if (!isValidSecretName(secretName)) {
      return context.json({ error: 'invalid secret name' }, 400);
    }

    const access = await requireProjectRouteCapability(context, projectId, 'configure');
    if (access instanceof Response) {
      return access;
    }

    return withProjectConfiguration(context, 'secret', async (db, project) => {
      await deleteProjectSecret(db, {
        projectId,
        name: secretName,
        actor: userActor(context.get('user').id, access.role),
      });

      if (project.active_deployment_id) {
        const dispatchNamespace = context.env.DISPATCH_NAMESPACE ?? DEFAULT_DISPATCH_NAMESPACE;
        const workerName = getProjectDeploymentWorkerName(
          project.slug,
          project.active_deployment_id,
        );
        try {
          await deleteWorkerSecret(context.env, dispatchNamespace, workerName, secretName);
        } catch (error) {
          return context.json(
            {
              error: 'secret deleted from storage but live propagation failed',
              name: secretName,
              liveUpdated: false,
              details: error instanceof Error ? error.message : String(error),
            },
            502,
          );
        }
      }

      return context.json({ ok: true, name: secretName });
    });
  });

export default app;
