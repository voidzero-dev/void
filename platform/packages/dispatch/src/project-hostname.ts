import {
  platformProjectWorkersDevHostname,
  platformWorkersDevAliasKey,
  PROJECT_DOMAIN_CHECK_PATH,
  readPlatformApplication,
} from '@void/platform';
import type { ProjectDomainCheckResponse } from '@void/platform';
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
 * workers.dev and project domains don't use this layer and keep the shared ISR cache.
 */
export function applicationEdgeCache(routing: Pick<RoutingEntry, 'projectDomain'>): Cache {
  const skips = (request: RequestInfo | URL) => {
    const { hostname } = new URL(
      typeof request === 'string' || request instanceof URL ? request : request.url,
    );
    return hostname.endsWith('.workers.dev') || hostname === routing.projectDomain?.hostname;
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
 * The route of the project whose project domain is one level above `hostname`, or null. Call this only
 * for a hostname without a route. Custom domains have no subdomains.
 */
export async function readProjectDomainRoute(
  hostname: string,
  env: Pick<Env, 'ROUTING'>,
): Promise<string | null> {
  const name = splitName(hostname);
  const raw = name && (await env.ROUTING.get(domainRouteKey(name.parent), { cacheTtl: 60 }));
  return raw && readRoutingEntry(raw)?.projectDomain?.hostname === name.parent ? raw : null;
}

/** For a response that dispatch returned before it read a route. */
export async function isSubdomainOfProjectDomain(hostname: string, env: Env): Promise<boolean> {
  if (extractSlug(hostname, env.BASE_HOSTNAME) || hostname.endsWith('.workers.dev')) {
    return false;
  }
  try {
    return (
      (await env.ROUTING.get(domainRouteKey(hostname), { cacheTtl: 60 })) === null &&
      (await readProjectDomainRoute(hostname, env)) !== null
    );
  } catch {
    // The caller only adds a stricter policy to its response, so assume that it is one.
    return true;
  }
}

/**
 * Tells the page or command that sets up a project domain that its requests reach this installation.
 * This needs no sign-in check, because Access is in front of a protected project.
 */
export async function respondToProjectDomainCheck(url: URL, env: Env): Promise<Response | null> {
  if (
    url.pathname !== PROJECT_DOMAIN_CHECK_PATH ||
    url.protocol !== 'https:' ||
    extractSlug(url.hostname, env.BASE_HOSTNAME)
  ) {
    return null;
  }
  const raw =
    (await env.ROUTING.get(domainRouteKey(url.hostname))) ??
    (await readProjectDomainRoute(url.hostname, env));
  const hostname = raw ? readRoutingEntry(raw)?.projectDomain?.hostname : undefined;
  if (!hostname || (url.hostname !== hostname && !url.hostname.endsWith(`.${hostname}`))) {
    return null;
  }
  return Response.json(
    {
      installationId: env.PLATFORM_INSTALLATION_ID ?? 'installation',
      hostname,
    } satisfies ProjectDomainCheckResponse,
    { headers: { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' } },
  );
}
