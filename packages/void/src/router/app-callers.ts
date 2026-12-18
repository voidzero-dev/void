import type { DeployManifest } from '@void/deploy-core';
import type { VoidConfig } from '../config.ts';
import { voidWarn } from '../log.ts';
import type { RouteDefinition } from './parse-filename.ts';

/** Ignored `allowApps` names already reported; a dev server rescans routes on every change. */
const warnedAllowApps = new Set<string>();

/**
 * The apps this app calls, by the name its code passes to `callApp()`. An entry whose `project`
 * is unset has no target and is left out, as undefined Cloudflare keys are.
 */
export function appCallTargets(
  config: Pick<VoidConfig, 'apps'>,
): NonNullable<DeployManifest['apps']> {
  const targets: NonNullable<DeployManifest['apps']> = {};
  for (const [name, { project }] of Object.entries(config.apps ?? {})) {
    if (project !== undefined) {
      targets[name] = { project };
    }
  }
  return targets;
}

/**
 * The projects allowed to call this app, by their `callers` name, each with the patterns of the
 * route files whose `allowApps` lists that name. The deploy manifest, the native entrypoint, the
 * dev server and the test harness all check calls against this one map.
 *
 * A name in `allowApps` that `callers` gives no project is ignored with a warning, so removing a
 * project from `callers` revokes it in every route file at once. The config loader drops unset
 * values, so a caller whose project comes from an unset variable reads as removed.
 */
export function appCallRoutes(
  config: Pick<VoidConfig, 'callers'>,
  routes: ReadonlyArray<Pick<RouteDefinition, 'pattern' | 'filePath' | 'allowApps'>>,
): NonNullable<DeployManifest['callers']> {
  const granted = new Map<string, { project: string; patterns: Set<string> }>();
  for (const [name, project] of Object.entries(config.callers ?? {})) {
    if (project !== undefined) {
      granted.set(name, { project, patterns: new Set() });
    }
  }
  for (const { pattern, filePath, allowApps } of routes) {
    for (const name of allowApps ?? []) {
      const grant = granted.get(name);
      if (grant) {
        grant.patterns.add(pattern);
        continue;
      }
      const warning = `routes: allowApps in '${filePath}' lists '${name}', which callers in void.config.ts gives no project, so that app can't call it. Add '${name}' to callers to accept its calls, or remove it from allowApps.`;
      if (!warnedAllowApps.has(warning)) {
        warnedAllowApps.add(warning);
        voidWarn(warning);
      }
    }
  }
  const grants: NonNullable<DeployManifest['callers']> = {};
  for (const [name, { project, patterns }] of granted) {
    grants[name] = { project, routes: [...patterns] };
  }
  return grants;
}
