import { applyHeaderRules } from '@void/edge';
import type { RoutingEntry } from '@voidcloud/api/routing-records';

export {
  applyHeaderRules,
  parseClearSiteData,
  sanitizeClearSiteData,
  type HeaderRule,
} from '@void/edge';

type HeaderRouting = Pick<RoutingEntry, 'filesFirst' | 'headerRules'>;

/** Applies a deployment's header rules, matched the way they were when it was made. */
export function applyDeploymentHeaders(
  response: Response,
  pathname: string,
  { filesFirst, headerRules }: HeaderRouting,
): Response {
  return applyHeaderRules(response, pathname, headerRules, { matchesNames: filesFirst === true });
}

/** The same for a page that can be stored, which had no header rules in earlier deployments. */
export function applyPageHeaders(
  response: Response,
  pathname: string,
  routing: HeaderRouting,
): Response {
  return routing.filesFirst ? applyDeploymentHeaders(response, pathname, routing) : response;
}
