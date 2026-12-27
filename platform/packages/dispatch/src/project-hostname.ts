import {
  platformProjectWorkersDevHostname,
  platformWorkersDevAliasKey,
  PROJECT_DOMAIN_CHECK_PATH,
  readPlatformApplication,
} from '@void/platform';
import type { ProjectDomainAnswer } from '@void/platform';
import { domainRouteKey, readProjectAlias, readRoutingEntry } from '@voidcloud/api/routing-records';
import type { RoutingEntry } from '@voidcloud/api/routing-records';
import type { Env } from './env.ts';
import { extractSlug, splitName } from './hostname.ts';

export async function resolveProjectHostname(
  hostname: string,
  env: Env,
): Promise<{ slug: string | null; projectId?: string; workersDev: boolean }> {
  const application = readPlatformApplication(env);
  const isWorkersDev =
    !!application.workersDev &&
    hostname.endsWith(`.${application.workersDev.subdomain}.workers.dev`);
  if (!isWorkersDev) {
    return { slug: extractSlug(hostname, env.BASE_HOSTNAME), workersDev: false };
  }
  const raw = await env.ROUTING.get(platformWorkersDevAliasKey(hostname));
  const project = raw ? readProjectAlias(raw) : null;
  if (project) {
    try {
      if (platformProjectWorkersDevHostname(project, application.workersDev) === hostname) {
        return { slug: project.slug, projectId: project.id, workersDev: true };
      }
    } catch {
      // The alias can survive a project identity change or a malformed write.
    }
  }
  return { slug: null, workersDev: true };
}

/**
 * The edge cache of a route's requests. The platform's token purges only its application zone, so
 * workers.dev and a project's own domain do without this layer and keep the shared ISR cache.
 */
export function applicationEdgeCache(routing: Pick<RoutingEntry, 'ownDomain'>): Cache {
  const skips = (request: RequestInfo | URL) => {
    const { hostname } = new URL(
      typeof request === 'string' || request instanceof URL ? request : request.url,
    );
    return hostname.endsWith('.workers.dev') || hostname === routing.ownDomain?.hostname;
  };
  return {
    async match(request, options) {
      return skips(request) ? undefined : caches.default.match(request, options);
    },
    async put(request, response) {
      if (!skips(request)) {
        await caches.default.put(request, response);
      }
    },
    async delete(request, options) {
      return skips(request) ? false : caches.default.delete(request, options);
    },
  };
}

/**
 * The route of a project whose own domain `hostname` is one level below, or null. Ask only for a
 * hostname without a route of its own. A project's other custom domains have no names.
 */
export async function readOwnDomainRoute(
  hostname: string,
  env: Pick<Env, 'ROUTING'>,
): Promise<string | null> {
  const name = splitName(hostname);
  const raw = name && (await env.ROUTING.get(domainRouteKey(name.parent), { cacheTtl: 60 }));
  return raw && readRoutingEntry(raw)?.ownDomain?.hostname === name.parent ? raw : null;
}

/** Whether a request that dispatch answered before it looked for a route is for such a name. */
export async function isOwnDomainName(hostname: string, env: Env): Promise<boolean> {
  if (extractSlug(hostname, env.BASE_HOSTNAME) || hostname.endsWith('.workers.dev')) {
    return false;
  }
  try {
    return (
      (await env.ROUTING.get(domainRouteKey(hostname), { cacheTtl: 60 })) === null &&
      (await readOwnDomainRoute(hostname, env)) !== null
    );
  } catch {
    // The caller only adds a stricter policy to its own answer, so take it for one.
    return true;
  }
}

/**
 * Says that a project's own domain reaches this installation, for the page or command that sets it
 * up. It asks for no sign-in: Access is in front of it where the project is protected.
 */
export async function answerProjectDomainCheck(url: URL, env: Env): Promise<Response | null> {
  if (
    url.pathname !== PROJECT_DOMAIN_CHECK_PATH ||
    url.protocol !== 'https:' ||
    extractSlug(url.hostname, env.BASE_HOSTNAME)
  ) {
    return null;
  }
  const raw =
    (await env.ROUTING.get(domainRouteKey(url.hostname))) ??
    (await readOwnDomainRoute(url.hostname, env));
  const hostname = raw ? readRoutingEntry(raw)?.ownDomain?.hostname : undefined;
  if (!hostname || (url.hostname !== hostname && !url.hostname.endsWith(`.${hostname}`))) {
    return null;
  }
  return Response.json(
    {
      installationId: env.PLATFORM_INSTALLATION_ID ?? 'installation',
      hostname,
    } satisfies ProjectDomainAnswer,
    { headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' } },
  );
}
