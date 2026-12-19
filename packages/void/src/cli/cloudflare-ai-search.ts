import { apiPath, CloudflareApiError } from '@void/deploy-cloudflare/api';
import type { CloudflareApi, CloudflareWorkerBinding } from '@void/deploy-cloudflare/api';

function isDenied(error: unknown): boolean {
  return error instanceof CloudflareApiError && (error.status === 401 || error.status === 403);
}

/**
 * Creates the AI Search namespaces a Worker binds that don't exist yet, as `wrangler deploy` does.
 * Cloudflare refuses to upload a Worker that binds a missing one. A Worker without the binding
 * makes no request.
 */
export async function ensureAiSearchNamespaces(
  api: CloudflareApi,
  accountId: string,
  bindings: ReadonlyArray<CloudflareWorkerBinding>,
): Promise<void> {
  const namespaces = new Set<string>();
  for (const binding of bindings) {
    // Every account has the `default` namespace.
    if (binding.type === 'ai_search_namespace' && binding.namespace !== 'default') {
      namespaces.add(binding.namespace);
    }
  }
  for (const name of namespaces) {
    try {
      await api.request('GET', apiPath`/accounts/${accountId}/ai-search/namespaces/${name}`);
      continue;
    } catch (error) {
      // A credential that can't read AI Search can still upload a Worker that binds an existing
      // namespace, so the upload decides.
      if (isDenied(error)) {
        continue;
      }
      if (!(error instanceof CloudflareApiError) || !error.isNotFound()) {
        throw error;
      }
    }
    try {
      await api.request('POST', apiPath`/accounts/${accountId}/ai-search/namespaces`, {
        json: { name },
      });
    } catch (error) {
      if (isDenied(error)) {
        throw new Error(
          `deploy: The AI Search namespace "${name}" does not exist, and this Cloudflare credential could not create it. Grant it Account → AI Search → Write, or create the namespace in the Cloudflare dashboard, then deploy again.\n${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      // Another deploy created it meanwhile.
      if (!(error instanceof CloudflareApiError) || !error.isAlreadyExists()) {
        throw error;
      }
    }
  }
}
