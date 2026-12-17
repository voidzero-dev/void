import { useRouter } from '@void/react';
import { useEffect, useRef } from 'react';
import type { FocusEvent, PointerEvent } from 'react';
import type { AdminFateClient } from '../fate/client.ts';
import {
  buildDetailRequest,
  cliVersionsRequest,
  dashboardRequest,
  deploymentDetailRequest,
  deploymentsPageRequest,
  pageMode,
  plansRequest,
  projectDetailRequest,
  projectsPageRequest,
  userDetailRequest,
  usersPageRequest,
} from '../fate/views.ts';
import { matchAdminRoute } from './pages.ts';

// Only warm read-only routes. Some admin GETs initiate operations or sign out.
export function prefetchAdminData(client: AdminFateClient, url: URL) {
  const path = url.pathname + url.search;
  switch (matchAdminRoute(url.pathname)) {
    case 'dashboard':
      return client.request(dashboardRequest, { mode: pageMode.dashboard });
    case 'users':
      return client.request(usersPageRequest(path), { mode: pageMode.directory });
    case 'projects':
      return client.request(projectsPageRequest(path), { mode: pageMode.directory });
    case 'deployments':
      return client.request(deploymentsPageRequest(path), { mode: pageMode.activity });
    case 'userDetail':
      return client.request(userDetailRequest(path), { mode: pageMode.detail });
    case 'projectDetail':
      return client.request(projectDetailRequest(path), { mode: pageMode.detail });
    case 'deploymentDetail':
      return client.request(deploymentDetailRequest(path), { mode: pageMode.activity });
    case 'buildDetail':
      return client.request(buildDetailRequest(path), { mode: pageMode.activity });
    case 'cliVersions':
      return client.request(cliVersionsRequest(path), { mode: pageMode.catalog });
    case 'plans':
      return client.request(plansRequest(path), { mode: pageMode.catalog });
    default:
      return undefined;
  }
}

// Astryx places a ClickableCard's anchor alongside its visible content.
function pointerTarget(event: PointerEvent) {
  const target = (event.target as Element).closest('a[href], .void-admin-metrics .void-admin-card');
  if (event.relatedTarget instanceof Node && target?.contains(event.relatedTarget)) {
    return null;
  }
  return target instanceof HTMLAnchorElement
    ? target
    : target?.querySelector<HTMLAnchorElement>('a[href]');
}

export function useAdminPrefetch(client: AdminFateClient) {
  const router = useRouter();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), [client, router.path]);

  function prefetch(link: HTMLAnchorElement) {
    if (!link.isConnected || link.target || link.hasAttribute('download')) {
      return;
    }
    const url = new URL(link.href);
    const path = url.pathname + url.search;
    if (url.origin !== location.origin || path === location.pathname + location.search) {
      return;
    }
    const data = prefetchAdminData(client, url);
    if (data) {
      // Let the destination handle failures if the user actually visits it.
      void Promise.all([data, router.prefetch(path)]).catch(() => {});
    }
  }

  return {
    onPointerOver(event: PointerEvent) {
      if (event.pointerType === 'touch') {
        return;
      }
      const link = pointerTarget(event);
      if (!link) {
        return;
      }
      clearTimeout(timer.current);
      timer.current = setTimeout(() => prefetch(link), 100);
    },
    onPointerOut(event: PointerEvent) {
      if (pointerTarget(event)) {
        clearTimeout(timer.current);
      }
    },
    onFocus(event: FocusEvent) {
      if (event.target instanceof HTMLAnchorElement && event.target.matches(':focus-visible')) {
        clearTimeout(timer.current);
        prefetch(event.target);
      }
    },
  };
}
