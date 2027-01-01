import { projectResourceBinding } from '@void/platform';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { createDb } from './db.ts';
import type { ApiEnv } from './env.ts';
import { platformDisabled } from './platform-gate.ts';
import { authorizedResource } from './project-bindings.ts';
import type { BindingIdentity } from './project-bindings.ts';

type Env = ApiEnv['Bindings'];
// Only ctx.props identifies the caller. Never accept identity, targets or lookup
// keys from the app. Keep helpers off the RPC surface of both entrypoints.
async function target(env: Env, props: BindingIdentity, kind: 'service' | 'secret') {
  if (!env.PLATFORM_PROJECT_BINDINGS || !props || (await platformDisabled(env))) {
    return;
  }
  const resource = await authorizedResource(createDb(env.HYPERDRIVE.connectionString), env, props);
  if (!resource || 'service' in resource !== (kind === 'service')) {
    return;
  }
  return env[projectResourceBinding(resource.id)];
}

export class ProjectService extends WorkerEntrypoint<Env, BindingIdentity> {
  override async fetch(request: Request): Promise<Response> {
    try {
      const service = await target(this.env, this.ctx.props, 'service');
      if (!service || !('fetch' in service)) {
        return new Response('Project binding unavailable.', { status: 403 });
      }
      return await service.fetch(request, { redirect: 'manual' });
    } catch {
      return new Response('Project binding unavailable.', { status: 503 });
    }
  }
}

export class ProjectSecret extends WorkerEntrypoint<Env, BindingIdentity> {
  async get(): Promise<string> {
    try {
      const secret = await target(this.env, this.ctx.props, 'secret');
      if (secret && 'get' in secret) {
        return await secret.get();
      }
    } catch {
      // RPC errors cross the tenant boundary. Do not send database or store errors.
    }
    throw new Error('Project binding unavailable.');
  }
}
