import { existsSync } from 'node:fs';
import { join } from 'pathslash';
import { stashCloudflareDeployPointer } from '../cloudflare-config.ts';
import { readConfig } from '../config.ts';
import type { VoidConfig } from '../config.ts';
import { detectFramework } from '../plugin-inference.ts';
import { frameworkAppCallsRefusal } from '../router/app-callers.ts';
import { hasOwnKey } from '../shared/has-own-key.ts';
import { buildEnv } from '../shared/untrusted-env.ts';
import { FRAMEWORK_WORKFLOWS_ERROR } from '../workflows/platform.ts';
import { scanWorkflowModules } from '../workflows/scan.ts';
import { getApiUrl, getToken, getTokenSource } from './auth.ts';
import { isExpiredTokenError, PlatformClient } from './client.ts';
import { maybeLinkCloudflareDeploy } from './cloudflare-link.ts';
import { withRecordedReadinessEnv } from './cloudflare-readiness.ts';
import { runCloudflareDeploy } from './deploy-cloudflare.ts';
import {
  log,
  assertEnvSchemaValid,
  assertProjectDeployAccess,
  createProjectFromSlug,
  promptDeployProjectConfig,
  resolveStaticDeployPreset,
  getGitCommit,
  resolveStaticBuildCommand,
  WORKERD_DEPLOY_ERROR,
} from './deploy-helpers.ts';
import { runFrameworkDeploy } from './deploy-managed-framework.ts';
import { runFullDeploy } from './deploy-managed-full.ts';
import { runStaticDeploy } from './deploy-managed-static.ts';
import { printDeployContext } from './deploy-summary.ts';
import type { RunDeployOptions, RunDeployTargetAdapter } from './deploy-types.ts';
import { collectGitDeployMetadata } from './git-metadata.ts';
import {
  exchangeGithubOidcForDeployToken,
  isGithubActionsOidcAvailable,
  maskGithubActionsSecret,
} from './github-oidc.ts';
import { assertInstalledVoidMatchesCli } from './installed-void.ts';
import { confirm, isCancel } from './interactive-prompts.ts';
import { openDeployLog } from './log-file.ts';
import type { CliLogger } from './log-file.ts';
import { buildDeployLogSummary } from './log-summary.ts';
import { promptForLoginToken } from './login.ts';
import {
  checkManagedCloudflareBindings,
  findRefusedManagedCloudflareKeys,
  managedCloudflareLeftoverNote,
  managedCloudflareRefusal,
  managedCloudflareSkipNotes,
  managedRunWorkerFirstRefusal,
  managedVoidConfig,
} from './managed-cloudflare-config.ts';
import { migrateLegacyVoidConfig } from './migrate.ts';
import { listPlatformConnections } from './platform-registry.ts';
import { detectPreset, FRAMEWORK_PRESETS } from './preset.ts';
import type { FrameworkPreset, StaticPreset } from './preset.ts';
import { readDeploymentPlatform, readProjectConfig } from './project.ts';
import type { DeploymentPlatform, ProjectConfig } from './project.ts';
import { getRequestedProjectSlug } from './resolve-project.ts';
import { findStaticOutputProblem } from './static-output.ts';
import type { DeployManifest, DeployTarget } from './types.ts';

export function resolveDeploymentPlatform(
  root: string,
  options?: RunDeployOptions,
): DeploymentPlatform {
  // Projects with no saved choice predate the init prompt and keep the Void default.
  return options?.platform ?? readDeploymentPlatform(root) ?? 'void';
}

/** Run `void deploy`; a failure carries a summary of the deploy log in its message. */
export async function runDeploy(root: string, options?: RunDeployOptions): Promise<void> {
  // The Cloudflare link check can evaluate void.config.ts, so record operator input first.
  options = withRecordedReadinessEnv(options ?? {});

  const cliLog = openDeployLog({
    mirrorToStderr: options?.debug === true || process.env.VOID_DEPLOY_DEBUG === '1',
  });
  cliLog.info('deploy_start', {
    cwd: root,
    projectSlug: options?.projectSlug,
    dir: options?.dir,
    spa: options?.spa === true ? true : undefined,
    skipBuild: options?.skipBuild === true ? true : undefined,
    skipMigrations: options?.skipMigrations === true ? true : undefined,
    preview: options?.preview,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
  });

  try {
    await runDeployInner(root, options, cliLog);
    cliLog.info('deploy_end', { ok: true });
  } catch (err) {
    cliLog.error('deploy_end', err, { ok: false });
    // Flush before reading the file back. The `Detailed log:` path is useless
    // on a CI runner that is destroyed with the job, so inline the errors and
    // the trailing timeline into the message the caller prints.
    await cliLog.close().catch(() => {});
    try {
      if (err instanceof Error) {
        const summary = buildDeployLogSummary(cliLog.path);
        if (summary) {
          err.message = `${err.message}\n${summary}`;
        }
      }
    } catch {
      // A postmortem aid must never replace the failure it describes. The
      // assignment alone can throw: `message` is read-only on a frozen Error
      // and getter-only on a DOMException, which an aborted fetch produces.
      // Losing the summary is fine; losing the deploy error is not.
    }
    throw err;
  } finally {
    await cliLog.close().catch(() => {});
  }
}

const cloudflareDeployTarget: RunDeployTargetAdapter = {
  target: 'cloudflare',
  async deploy(root, options, cliLog): Promise<void> {
    if (options.projectSlug !== undefined) {
      throw new Error(
        'deploy: --project is not supported with platform cloudflare — this platform deploys to your own Cloudflare account and no Void project is involved.',
      );
    }
    assertInstalledVoidMatchesCli(root);
    if (migrateLegacyVoidConfig(root)) {
      log.step(
        'Migrated project configuration to void.config.ts. Commit void.config.ts and void.lock.json.',
      );
    }
    return runCloudflareDeploy(root, options, cliLog);
  },
};

const voidDeployTarget: RunDeployTargetAdapter = {
  target: 'void',
  deploy: runManagedDeploy,
};

const deployTargets: Record<DeployTarget, RunDeployTargetAdapter> = {
  cloudflare: cloudflareDeployTarget,
  void: voidDeployTarget,
};

async function runDeployInner(
  root: string,
  options: RunDeployOptions | undefined,
  cliLog: CliLogger,
): Promise<void> {
  const link = await maybeLinkCloudflareDeploy(root, options);
  if (link === 'cancelled') {
    log.info('Deployment cancelled.');
    return;
  }
  if (link === 'existing') {
    options = { ...options, platform: 'cloudflare', reuseExistingWorker: true };
  }
  const platform = resolveDeploymentPlatform(root, options);
  if (options?.atomic && platform !== 'cloudflare') {
    throw new Error('deploy: --atomic is available only for Cloudflare Workers.');
  }
  if (options?.readinessAttempts !== undefined && platform !== 'cloudflare') {
    throw new Error('deploy: --readiness-attempts is available only for Cloudflare Workers.');
  }

  if (platform === 'none') {
    throw new Error(
      'deploy: deployment setup was skipped during `void init`. Pass `--platform cloudflare` or `--platform void` to choose a destination.',
    );
  }

  cliLog.info('deploy_target', { target: platform });

  try {
    return await deployTargets[platform].deploy(root, options ?? {}, cliLog);
  } finally {
    if (existsSync(join(root, 'void.config.ts'))) {
      stashCloudflareDeployPointer(root);
    }
  }
}

/** What a managed deploy reads from the project before it creates a project or builds. */
type ManagedDeployConfig = {
  voidConfig: VoidConfig;
  /** The static output to publish, or null for a Worker or framework deploy. */
  staticPreset: StaticPreset | null;
  framework: ReturnType<typeof detectFramework>;
};

async function runManagedDeploy(
  root: string,
  options: RunDeployOptions,
  cliLog: CliLogger,
): Promise<void> {
  // Resolve the connected recipient before credentials, OIDC, builds, or platform requests.
  const apiUrl = getApiUrl(root);
  const requestedProjectSlug = getRequestedProjectSlug(options);
  let reauthenticated = false;
  let displayedProject: string | undefined;
  // Loaded once the reader check passes, and before the deploy creates a project or builds:
  // the platform cannot honor refused keys, so the deploy would ship with their bindings
  // undefined, and a static output that is the project root would publish the project. The
  // config and project layout alone decide, so a refused deploy leaves the platform untouched.
  let loadedConfig: ManagedDeployConfig | undefined;
  function loadDeployConfig(): ManagedDeployConfig {
    if (loadedConfig) {
      return loadedConfig;
    }
    if (migrateLegacyVoidConfig(root)) {
      log.step(
        'Migrated project configuration to void.config.ts. Commit void.config.ts and void.lock.json.',
      );
    }
    // Resolve the app type: void.config.ts > CLI flags > auto-detection.
    const config = readConfig(root);
    cliLog.info('config_resolved', {
      target: config.target,
      appType: config.inference?.appType,
      output: config.output,
    });
    // Before the refused keys: their error says how to deploy, which this target can't do.
    if (config.target === 'workerd') {
      throw new Error(WORKERD_DEPLOY_ERROR);
    }
    const refused = findRefusedManagedCloudflareKeys(config);
    const refusal = managedCloudflareRefusal(refused);
    if (refusal) {
      cliLog.info('managed_cloudflare_settings_refused', { settings: refused.join(', ') });
      throw refusal;
    }
    const unsupported =
      managedRunWorkerFirstRefusal(config) ?? frameworkAppCallsRefusal(root, config);
    if (unsupported) {
      throw unsupported;
    }
    for (const note of managedCloudflareSkipNotes(config)) {
      log.info(note);
    }
    const voidConfig = managedVoidConfig(config);
    // Static overrides win over a detected framework.
    const framework = detectFramework(root);
    let staticPreset = resolveStaticDeployPreset(root, voidConfig, options);
    if (!staticPreset && !framework && !voidConfig.inference?.appType) {
      // No configured app type and no detected framework — detect from project structure.
      // `strictBackend` only here: this is the branch where the user has said
      // NOTHING about the app type, so an SSG project that also has a backend is
      // genuinely ambiguous and must be refused rather than silently deployed as
      // static. The explicit-intent paths (`--dir`, configured
      // `inference.appType`) resolve through `resolveStaticDeployPreset` above
      // and keep working without the guard.
      staticPreset = detectPreset(root, { spa: options?.spa, strictBackend: true });
    }
    // `runStaticDeploy` checks again for the output a full deploy hands it.
    const outputProblem = staticPreset && findStaticOutputProblem(root, staticPreset.outputDir);
    if (outputProblem) {
      throw new Error(outputProblem);
    }
    loadedConfig = { voidConfig, staticPreset, framework };
    return loadedConfig;
  }
  /** Before the deploy creates a project or builds: what an older platform would only ignore. */
  async function requirePlatformSupport(client: PlatformClient): Promise<void> {
    if (loadDeployConfig().voidConfig.routing?.subdomains) {
      await client.requireSubdomainsSupport();
    }
  }
  while (true) {
    try {
      // Project IDs and implicit slugs belong to the platform that issued them.
      // Re-read after reauthentication: this attempt may have established its first link.
      const savedProject = readProjectConfig(root);
      const linkedProject = savedProject?.platformUrl === apiUrl ? savedProject : null;
      if (savedProject && !linkedProject && !requestedProjectSlug) {
        throw new Error(
          `deploy: This project is linked to ${savedProject.platformUrl}. Pass --project <slug> to deploy to ${apiUrl} without changing the saved link.`,
        );
      }
      // Token precedence: VOID_TOKEN, then GitHub Actions OIDC, then the saved
      // login. OIDC must beat the saved login so a leftover `void account login`
      // on a reused runner cannot preempt it.
      let token = process.env.VOID_TOKEN ? getToken(root) : null;
      if (!token && isGithubActionsOidcAvailable()) {
        // A workflow with `id-token: write` intends OIDC, so an unknown slug is a
        // hard error rather than a fallback to the saved login.
        const slug = requestedProjectSlug ?? linkedProject?.slug;
        if (!slug) {
          throw new Error(
            'deploy: running in GitHub Actions but the project is unknown — pass --project <slug> or link the project.',
          );
        }
        cliLog.info('github_oidc_exchange_start', { slug });
        const tokenOrigin = getApiUrl(root);
        token = await exchangeGithubOidcForDeployToken(tokenOrigin, slug);
        maskGithubActionsSecret(token);
        // Treat the exchanged token like an explicit CI token; `buildEnv()`
        // still removes it from every project-controlled child.
        process.env.VOID_TOKEN = token;
        process.env.VOID_API_URL = tokenOrigin;
        cliLog.info('github_oidc_exchange_success', { slug });
      }
      token ??= getToken(root);
      if (!token) {
        throw new Error('No auth token found. Run `void account login` first.');
      }

      // Access credentials stay in `process.env` for the expired-token re-auth
      // below; `buildEnv()` removes them from each project-controlled child.
      const client = new PlatformClient(token, { root, cliLog });
      if (options.skipMigrations) {
        await client.requireMigrationSkipSupport();
      }

      // Resolve the target project: CLI flag > env var > linked project file.
      let config: ProjectConfig | null = null;

      if (requestedProjectSlug) {
        // Most deploys already have a project ID. The existing single-project
        // endpoint avoids account-wide history/traffic queries even when CI
        // also sets VOID_PROJECT to the linked slug.
        const linked =
          linkedProject?.slug === requestedProjectSlug
            ? await client.getProject(linkedProject.projectId)
            : null;
        const project =
          linked?.slug === requestedProjectSlug
            ? linked
            : await client.findProjectBySlug(requestedProjectSlug);
        assertProjectDeployAccess(project ?? undefined);
        config = project ? { projectId: project.id, slug: project.slug } : null;

        if (!config) {
          await requirePlatformSupport(client);
          if (!process.stdin.isTTY) {
            // CI: auto-create when --project is explicitly specified
            config = await createProjectFromSlug(root, client, requestedProjectSlug, cliLog);
          } else {
            const shouldCreate = await confirm({
              message: `Project "${requestedProjectSlug}" does not exist. Create it?`,
            });
            if (isCancel(shouldCreate) || !shouldCreate) {
              log.info('Deploy cancelled.');
              process.exit(0);
            }

            config = await createProjectFromSlug(root, client, requestedProjectSlug, cliLog);
          }
        }
      } else {
        config = linkedProject;
        if (config) {
          const { projectId, slug } = config;
          const project = await client.getProject(projectId);
          if (!project) {
            throw new Error(
              `deploy: The linked project "${slug}" is unavailable or you no longer have access. ` +
                'Ask a project admin or owner to restore access, or choose another project with `--project <slug>`.',
            );
          }
          assertProjectDeployAccess(project);
        }
      }

      if (!config && !process.stdin.isTTY) {
        throw new Error(
          'No project specified. Set `VOID_PROJECT`, pass `--project <slug>`, or commit `.void/project.json`.',
        );
      }

      if (!config) {
        await requirePlatformSupport(client);
        config = await promptDeployProjectConfig(root, client, cliLog);
      }

      cliLog.info('project_resolved', {
        projectId: config.projectId,
        slug: config.slug,
      });
      if (displayedProject !== config.slug) {
        const destination =
          listPlatformConnections().find((connection) => connection.apiUrl === apiUrl)
            ?.displayName ?? new URL(apiUrl).hostname;
        printDeployContext(config.slug, destination);
        displayedProject = config.slug;
      }
      const { voidConfig, staticPreset: preset, framework: detected } = loadDeployConfig();
      await requirePlatformSupport(client);
      const subdomains = voidConfig.routing?.subdomains
        ? await client.getProjectSubdomains(config.projectId)
        : undefined;
      if (subdomains?.certificateWarning) {
        log.warn(subdomains.certificateWarning);
      }

      // Once packaged: entries of keys the platform provides, beyond what it binds for this app.
      function assertCloudflareBindingsProvided(manifest: DeployManifest): void {
        const { unprovided, leftovers } = checkManagedCloudflareBindings(voidConfig, manifest);
        const error = managedCloudflareRefusal(unprovided);
        if (error) {
          cliLog.info('managed_cloudflare_settings_refused', { settings: unprovided.join(', ') });
          throw error;
        }
        const note = managedCloudflareLeftoverNote(leftovers);
        if (note) {
          log.info(note);
        }
      }

      // A Worker deploy that would stop on a missing secret stops before it builds the app or
      // sets up Hyperdrive. The deploy checks again after the build, before the upload. Static
      // sites have no Worker to read secrets, and a static-output Void app learns whether it ships
      // one only after prerendering, so only the final check covers it.
      if (!preset && !(voidConfig.output === 'static' && !detected)) {
        await assertEnvSchemaValid(root, client, config.projectId, voidConfig.worker?.vars);
      }

      // Detect git commit before build (only when not skipping build). Same scrub as
      // `getGitCommit`: these git children can reach repo-configured hooks/credential helpers.
      const gitMetadata = collectGitDeployMetadata(
        root,
        options?.skipBuild ? null : getGitCommit(root),
        process.env,
        buildEnv(),
      );
      if (!preset && detected) {
        if (scanWorkflowModules(root).length) {
          throw new Error(FRAMEWORK_WORKFLOWS_ERROR);
        }
        cliLog.info('framework_detected', {
          name: detected.name,
          class: detected.class,
        });
        const fwPreset: FrameworkPreset | undefined = hasOwnKey(FRAMEWORK_PRESETS, detected.name)
          ? FRAMEWORK_PRESETS[detected.name]
          : undefined;
        if (detected.class === 'b' || detected.class === 'c') {
          if (!fwPreset) {
            throw new Error(`No deploy preset found for framework "${detected.name}".`);
          }
          await runFrameworkDeploy(
            root,
            config,
            client,
            detected,
            fwPreset,
            voidConfig,
            options?.skipBuild,
            gitMetadata,
            cliLog,
            options.skipMigrations,
            assertCloudflareBindingsProvided,
            subdomains,
          );
        } else {
          // Class A: preset is optional (e.g. vinext probes at runtime)
          await runFullDeploy(
            root,
            config,
            client,
            voidConfig,
            fwPreset,
            options?.skipBuild,
            gitMetadata,
            detected,
            cliLog,
            options.skipMigrations,
            assertCloudflareBindingsProvided,
            subdomains,
          );
        }
        return;
      }
      // appType === "void" or "framework" without a detected framework → full deploy.

      if (preset) {
        await runStaticDeploy(
          root,
          config,
          client,
          {
            ...preset,
            buildCommand: resolveStaticBuildCommand(
              preset,
              voidConfig.inference?.build,
              Boolean(options?.dir),
            ),
          },
          options?.skipBuild,
          gitMetadata,
          undefined,
          undefined,
          undefined,
          undefined,
          voidConfig.routing,
          cliLog,
          assertCloudflareBindingsProvided,
          undefined,
          undefined,
          undefined,
          subdomains,
        );
      } else {
        await runFullDeploy(
          root,
          config,
          client,
          voidConfig,
          undefined,
          options?.skipBuild,
          gitMetadata,
          undefined,
          cliLog,
          options.skipMigrations,
          assertCloudflareBindingsProvided,
          subdomains,
        );
      }
      return;
    } catch (error) {
      if (isExpiredTokenError(error)) {
        if (getTokenSource() === 'ci') {
          // oxlint-disable-next-line preserve-caught-error -- Credential errors are translated without including provider details.
          throw new Error(
            '`VOID_TOKEN` is invalid or expired. Generate a new token and try again.',
          );
        }
        if (!process.stdin.isTTY || reauthenticated) {
          // oxlint-disable-next-line preserve-caught-error -- Credential errors are translated without including provider details.
          throw new Error('Auth token expired. Run `void account login` and try again.');
        }
        log.warn('Auth token expired. Re-authenticating...');
        await promptForLoginToken(root);
        log.step('Re-authenticated. Retrying deploy...');
        reauthenticated = true;
        continue;
      }
      throw error;
    }
  }
}

export { type RunDeployOptions } from './deploy-types.ts';

export { parseRootWranglerConfig } from '@void/deploy-cloudflare';
export { resolveDeployTransport } from './deploy-transport.ts';
export { deriveWorkerName } from './deploy-resources.ts';
export { checkWranglerMigrationApplySet } from './deploy-migrations.ts';
export {
  createDeployWranglerRunner,
  isWranglerNonInteractiveOrCI,
  runWranglerAuthToken,
} from './deploy-cloudflare-auth.ts';
export { discoverRootWranglerConfig } from './deploy-cloudflare.ts';
