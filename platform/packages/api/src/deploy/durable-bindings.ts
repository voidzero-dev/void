import type { DeployManifest } from '../types.ts';
import { sortUnique } from './serving-assets.ts';

/** The migrations of a new script, from a manifest whose migrations were set for this deployment. */
export function buildDurableObjectUploadMigrations(
  manifest: Pick<DeployManifest, 'websocket' | 'live'>,
):
  | {
      new_tag: string;
      steps: ReadonlyArray<{ new_sqlite_classes: ReadonlyArray<string> }>;
    }
  | undefined {
  const migrations = [
    ...(manifest.websocket?.migrations ?? []),
    ...(manifest.live?.migrations ?? []),
  ];
  const last = migrations.at(-1);
  return (
    last && {
      new_tag: last.tag,
      steps: migrations.map(({ newSqliteClasses = [] }) => ({
        new_sqlite_classes: newSqliteClasses,
      })),
    }
  );
}

export function buildWebSocketUploadBindings(
  websocket: DeployManifest['websocket'] | undefined,
): ReadonlyArray<{
  type: 'durable_object_namespace';
  name: string;
  class_name: string;
}> {
  if (!websocket) {
    return [];
  }

  const bindings = new Map<string, string>();

  for (const route of websocket.routes) {
    const bindingName = route.bindingName ?? route.className;
    bindings.set(bindingName, route.className);
  }

  const boundClasses = new Set(bindings.values());
  for (const className of sortUnique(websocket.classes)) {
    if (!boundClasses.has(className)) {
      bindings.set(className, className);
    }
  }

  return Array.from(bindings, ([name, class_name]) => ({
    type: 'durable_object_namespace',
    name,
    class_name,
  }));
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

export function buildLiveUploadBindings(live: DeployManifest['live'] | undefined): ReadonlyArray<{
  type: 'durable_object_namespace';
  name: string;
  class_name: string;
}> {
  if (!live) {
    return [];
  }
  return [
    {
      type: 'durable_object_namespace',
      name: live.bindingName,
      class_name: live.className,
    },
  ];
}

/*
 * Each deployment uploads a new script with its own Durable Object namespaces, so its migrations
 * create only the classes this build exports, whatever earlier deployments used. They are stored
 * in the manifest because a platform rolled back to an earlier release plans from them.
 */

export function enrichWebSocketManifest(manifest: DeployManifest): DeployManifest {
  if (!manifest.websocket) {
    return manifest;
  }
  const classes = sortUnique(manifest.websocket.classes);
  return {
    ...manifest,
    websocket: {
      ...manifest.websocket,
      classes,
      migrations: classes.length > 0 ? [{ tag: 'ws-v1', newSqliteClasses: classes }] : [],
    },
  };
}

export function enrichLiveManifest(manifest: DeployManifest): DeployManifest {
  if (!manifest.live) {
    return manifest;
  }
  const { className } = manifest.live;
  return {
    ...manifest,
    live: {
      ...manifest.live,
      classes: [className],
      migrations: [{ tag: 'live-v1', newSqliteClasses: [className] }],
    },
  };
}
