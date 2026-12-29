import type { DeployManifest } from '../types.ts';
import { sortUnique } from './serving-assets.ts';

/**
 * Lists the app's WebSocket and `void/live` classes among its Durable Objects, so that each runs
 * in its class's own lasting script. A class the application script held itself would start empty
 * on every deployment, because each one uploads a new script.
 */
export function hostRoomAndLiveClasses(manifest: DeployManifest): DeployManifest {
  const { websocket, live } = manifest;
  if (!websocket && !live) {
    return manifest;
  }
  const routes = websocket?.routes ?? [];
  const routed = new Set(routes.map(({ className }) => className));
  const classes = sortUnique(websocket?.classes ?? []);
  const bindings = [
    ...(manifest.durableObjects?.bindings ?? []),
    ...routes.map(({ bindingName, className }) => ({
      bindingName: bindingName ?? className,
      className,
      storage: 'sqlite' as const,
    })),
    ...classes
      .filter((className) => !routed.has(className))
      .map((className) => ({ bindingName: className, className, storage: 'sqlite' as const })),
    ...(live
      ? [{ bindingName: live.bindingName, className: live.className, storage: 'sqlite' as const }]
      : []),
  ];
  return {
    ...manifest,
    ...(bindings.length > 0 && { durableObjects: { bindings } }),
    // Nothing here reads the migrations. A platform rolled back to a release that uploads these
    // classes with each application script plans the next deployment's migrations from them.
    ...(websocket && {
      websocket: {
        ...websocket,
        classes,
        migrations: classes.length > 0 ? [{ tag: 'ws-v1', newSqliteClasses: classes }] : [],
      },
    }),
    ...(live && {
      live: {
        ...live,
        classes: [live.className],
        migrations: [{ tag: 'live-v1', newSqliteClasses: [live.className] }],
      },
    }),
  };
}

/**
 * Tenant code receives only the controller service. It cannot access the raw
 * container namespace, accounting control, or lifecycle callbacks.
 */
export function buildSandboxUploadBindings(
  sandbox: DeployManifest['sandbox'] | undefined,
  controllerWorkerName?: string,
): ReadonlyArray<{
  type: 'service';
  name: string;
  service: string;
  entrypoint: 'SandboxService';
}> {
  if (!sandbox) {
    return [];
  }
  if (!controllerWorkerName) {
    throw new Error('Sandbox controller Worker name is required.');
  }
  return [
    {
      type: 'service',
      name: '__VOID_SANDBOX',
      service: controllerWorkerName,
      entrypoint: 'SandboxService',
    },
  ];
}
