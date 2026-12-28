import { existsSync, lstatSync, statSync } from 'node:fs';
import { cleanBuildOutputDir, readBuildOutput } from '@cloudflare/build-output-utils';
import {
  appendCloudflareAssetsIgnore,
  parseRootWranglerConfig,
  readStoredResourceName,
  resolveD1MigrateTarget,
  assertCloudflareDurableObjectLifecycleSupported,
} from '@void/deploy-cloudflare';
import { dirname, join, relative, resolve } from 'pathslash';
import { analyzeApplication } from '../application-routing.ts';
import type { VoidConfig } from '../config.ts';
import { collectMigrations } from '../migrations/collect.ts';
import { SqliteMigrationError } from '../migrations/sqlite-validation.ts';
import type { detectFramework } from '../plugin-inference.ts';
import { appCallEntryPoints } from '../router/app-call-entry-points.ts';
import type { AppCallEntryPoint } from '../router/app-call-entry-points.ts';
import { readBuiltAppCalls } from '../shared/built-app-calls.ts';
import { readBuiltMiddleware } from '../shared/built-middleware.ts';
import { PRIVATE_PROJECT_FILES } from '../shared/cloudflare-asset-ignore.ts';
import {
  CLOUDFLARE_DEPLOY_BUILD_ENV,
  CLOUDFLARE_QUEUE_NAMES_BUILD_ENV,
  CLOUDFLARE_WORKER_NAME_BUILD_ENV,
} from '../shared/env.ts';
import { CLOUDFLARE_PRESERVE_BINDINGS_BUILD_ENV } from '../shared/version-metadata.ts';
import { workerAssetFiles } from '../shared/worker-assets.ts';
import { readBuildOutputDirs, resolveBuildOutputDirs } from './build-output-dir.ts';
import { prepareCfBuildOutput, prepareCfFrameworkBuildOutput } from './cf-build-output.ts';
import type { CfBuildOutput } from './cf-build-output.ts';
import { record } from './cf-config-migrate.ts';
import { prepareNativeWorkerDeploy } from './cf-worker-deploy-output.ts';
import {
  readGeneratedDeployConfig,
  verifyCloudflareDeployArtifact,
  deduplicateGeneratedCompatibilityFlags,
  validateCloudflarePostBuildEnv,
  resolveGeneratedDeployConfigPathDefault,
} from './deploy-artifact-validation.ts';
import {
  DEPLOY_BINDING_IDENTITY_FIELDS,
  bindingIdentityKey,
  deployPointerPath,
} from './deploy-binding-snapshot.ts';
import { buildOrExit } from './deploy-build.ts';
import {
  activeWorkflowVersionForRemoval,
  createCloudflareProvisionRunner,
} from './deploy-cloudflare-helpers.ts';
import type { CloudflareDeploySource, CloudflarePreflight } from './deploy-cloudflare-preflight.ts';
import { prepareCloudflareFrameworkArtifact } from './deploy-cloudflare-static.ts';
import { log } from './deploy-helpers.ts';
import {
  validateAuthMigrationSchema,
  assertRemoteMigrationsDeployable,
  checkWranglerMigrationApplySet,
} from './deploy-migrations.ts';
import { formatBytes, withDeployStep } from './deploy-progress.ts';
import type { DeployProgress } from './deploy-progress.ts';
import {
  scrubManagedDeployBuildMarkers,
  scrubWranglerAuthCredentials,
  deployChildEnv,
} from './deploy-transport.ts';
import type { ResolvedCloudflareDeployDeps } from './deploy-types.ts';
import { readGeneratedWranglerConfigFile } from './generated-wrangler-config.ts';
import type { CliLogger } from './log-file.ts';
import { noteMiddlewareStarts } from './middleware-note.ts';
import { getErrorMessage } from './output.ts';
import type { FrameworkPreset } from './preset.ts';
import { deleteEnvVarCaseAware, isRealKvId, provisionCloudflareResources } from './provision.ts';
import { findBindingNameOwner } from './wrangler.ts';

export type CloudflareBuild = Awaited<ReturnType<typeof buildCloudflareWorker>>;

/** Measure the staged files after framework wrapping, before compression. */
async function reportBuildSize(directory: string) {
  const { workers } = await readBuildOutput(directory);
  let js = 0;
  let modules = 0;
  let assets = 0;
  for (const { config, bundleDir, assetsDir } of Object.values(workers)) {
    if (bundleDir && config.manifest) {
      for (const [name, { type }] of Object.entries(config.manifest.modules)) {
        if (type === 'sourcemap') {
          continue;
        }
        const size = statSync(join(bundleDir, name)).size;
        if (type === 'esm' || type === 'cjs') {
          js += size;
        } else {
          modules += size;
        }
      }
    }
    if (assetsDir) {
      for (const file of workerAssetFiles(assetsDir)) {
        assets += statSync(file).size;
      }
    }
  }
  log.info(
    `Worker JavaScript ${formatBytes(js)} · ${formatBytes(modules)} other modules · ${formatBytes(assets)} static assets (uncompressed)`,
  );
}

/** Build the Worker without Cloudflare credentials, then run the post-build gates. */
export async function buildCloudflareWorker(input: {
  readonly root: string;
  readonly voidConfig: VoidConfig;
  readonly deps: ResolvedCloudflareDeployDeps;
  readonly exit: (code: number) => never;
  readonly atomic: boolean;
  readonly retainOutput: (output: CfBuildOutput) => void;
  readonly skipMigrations?: boolean;
  readonly frameworkPreset: FrameworkPreset | undefined;
  readonly detectedFramework: ReturnType<typeof detectFramework>;
  readonly source: CloudflareDeploySource;
  readonly preflight: CloudflarePreflight;
  readonly cliLog?: CliLogger;
  /** Times the build and the checks after it for the deploy's estimate. */
  readonly progress?: DeployProgress;
}): Promise<{
  /** What other apps may call in this build. */
  calledBy: Array<AppCallEntryPoint>;
  migrations: ReturnType<typeof collectMigrations>;
  d1MigrateToken: string | undefined;
  generatedConfigPath: string;
  previousWorkflowVersionId?: string;
  preparedConfigPath?: string;
  prepareBuildOutput: () => ReturnType<typeof prepareCfBuildOutput>;
}> {
  const { root, voidConfig, deps, exit, atomic, frameworkPreset, detectedFramework } = input;
  const {
    configPath,
    needsAI,
    aiBindingName,
    inferredBrowserBinding,
    migrationsDir,
    dialect,
    authEnabled,
    desired,
  } = input.source;
  const {
    accountId,
    apiBaseUrl,
    stagesBuildOutput,
    existingWorker,
    workerName,
    schemaFacts,
    assertUploaderStillPinned,
    runWrangler,
    approvedHandoffKv,
    flagshipAppId,
    verification: { bindingIdentitySnapshot },
  } = input.preflight;

  const buildChildEnv = scrubManagedDeployBuildMarkers(
    scrubWranglerAuthCredentials(deployChildEnv(accountId, apiBaseUrl)),
  );
  // Tell void:env to build Worker vars from portable production dotenv files
  // only. Outside this deploy path Vite keeps its standard dotenv behavior,
  // but local files cannot be serialized into the artifact this command uploads.
  deleteEnvVarCaseAware(buildChildEnv, CLOUDFLARE_DEPLOY_BUILD_ENV);
  buildChildEnv[CLOUDFLARE_DEPLOY_BUILD_ENV] = '1';
  deleteEnvVarCaseAware(buildChildEnv, CLOUDFLARE_WORKER_NAME_BUILD_ENV);
  buildChildEnv[CLOUDFLARE_WORKER_NAME_BUILD_ENV] = workerName;
  deleteEnvVarCaseAware(buildChildEnv, CLOUDFLARE_QUEUE_NAMES_BUILD_ENV);
  if (desired.queueNames) {
    buildChildEnv[CLOUDFLARE_QUEUE_NAMES_BUILD_ENV] = JSON.stringify(desired.queueNames);
  }
  deleteEnvVarCaseAware(buildChildEnv, CLOUDFLARE_PRESERVE_BINDINGS_BUILD_ENV);
  if (existingWorker) {
    buildChildEnv[CLOUDFLARE_PRESERVE_BINDINGS_BUILD_ENV] = '1';
  }
  // The env-schema probes run with NODE_ENV=production; `vite build` keeps an ambient value, so
  // pin it here too.
  deleteEnvVarCaseAware(buildChildEnv, 'NODE_ENV');
  buildChildEnv.NODE_ENV = 'production';
  // The build runs project code without credentials, but it can edit files, including the
  // pinned uploader. The uploader is re-checked after it and before every credentialed run.
  const nativeBuild = stagesBuildOutput && frameworkPreset?.cloudflareArtifact !== 'worker-output';
  const astroConfigPath =
    stagesBuildOutput && detectedFramework?.name === 'astro' && frameworkPreset
      ? join(root, frameworkPreset.workerDir, 'wrangler.json')
      : undefined;
  const astroComplianceRegion = astroConfigPath
    ? parseRootWranglerConfig(configPath).compliance_region
    : undefined;
  await buildOrExit(async () => {
    // Remove the output of the last build, which this build may not replace.
    const { viteRoot } = readBuildOutputDirs(root);
    if (nativeBuild && existsSync(join(viteRoot, '.cloudflare/output'))) {
      if (lstatSync(join(viteRoot, '.cloudflare')).isSymbolicLink()) {
        throw new Error('Cloudflare Build Output must be inside the project.');
      }
      await cleanBuildOutputDir(viteRoot);
    }
    input.progress?.start('build');
    await deps.runBuild(buildChildEnv, input.progress);
  }, exit);
  const calledBy = appCallEntryPoints(
    !detectedFramework && existsSync(deployPointerPath(root))
      ? readBuiltAppCalls(dirname(resolveGeneratedDeployConfigPathDefault(root)))
      : undefined,
  );
  input.progress?.start('prepare');
  log.step(withDeployStep(input.progress, 'Preparing deployment...'));
  // The framework wrapper replaces the pointer with Void's canonical config. Keep the Astro
  // adapter's runtime defaults from this build before it does so.
  const astroConfig =
    astroConfigPath &&
    existsSync(deployPointerPath(root)) &&
    resolveGeneratedDeployConfigPathDefault(root) === astroConfigPath
      ? readGeneratedWranglerConfigFile(astroConfigPath)
      : undefined;
  let native: Awaited<ReturnType<typeof prepareNativeWorkerDeploy>> | undefined;
  if (nativeBuild && existsSync(join(readBuildOutputDirs(root).viteRoot, '.cloudflare/output'))) {
    const path = resolveGeneratedDeployConfigPathDefault(root);
    if (
      !verifyCloudflareDeployArtifact(root, {
        ...input.preflight.verification,
        preparedConfigPath: path,
        requiredSecretNames: schemaFacts.requiredKeys,
      })
    ) {
      return exit(1);
    }
    native = await prepareNativeWorkerDeploy(
      root,
      path,
      accountId,
      input.preflight.complianceRegion,
    );
    input.retainOutput(native.output);
  }
  if (detectedFramework && frameworkPreset) {
    try {
      await prepareCloudflareFrameworkArtifact({
        root,
        configPath,
        accountId,
        workerName,
        voidConfig,
        framework: detectedFramework,
        preset: frameworkPreset,
        nativeOutput: native?.output.directory,
        requiredSecretNames: schemaFacts.requiredKeys,
        ai: needsAI ? { binding: aiBindingName } : undefined,
        browser: inferredBrowserBinding ? { binding: inferredBrowserBinding } : undefined,
        preserveBindings: existingWorker !== null,
        cloudflareQueueNames: desired.queueNames,
      });
    } catch (error) {
      log.error(
        `deploy: could not prepare ${detectedFramework.name} for Cloudflare — ${getErrorMessage(error)}`,
      );
      return exit(1);
    }
    await native?.verifyFrameworkWrapper();
  }
  if (!assertUploaderStillPinned()) {
    return exit(1);
  }

  // Build plugins can add or rewrite migrations, and the remote apply reads the files on disk,
  // so every gate below uses this post-build set.
  const migrations = collectMigrations(migrationsDir);
  if (existingWorker && migrations.length) {
    throw new Error(
      'The build added database migrations. Link the existing site before making schema changes.',
    );
  }

  // A build plugin can add migrations after the pre-build source scan. Require the production URL
  // again against the post-build ground truth so no injected migration can be silently skipped.
  if (
    !input.skipMigrations &&
    dialect !== 'sqlite' &&
    migrations.length > 0 &&
    !process.env.DATABASE_URL
  ) {
    log.error(
      `deploy: the build added ${dialect === 'mysql' ? 'MySQL' : 'PostgreSQL'} migrations, but DATABASE_URL is not set. ` +
        'Refusing to upload a Worker against an unmigrated database.',
    );
    return exit(1);
  }

  // Worker Versions cannot apply a new Durable Object class migration to an existing Worker.
  // Check the active migration tag before any remote database or secret change. A build that
  // left no deploy pointer fails here too.
  let previousWorkflowVersionId: string | undefined;
  try {
    const lifecycleConfigPath = native?.configPath ?? readGeneratedDeployConfig(root).path;
    if (
      atomic &&
      !Array.isArray(parseRootWranglerConfig(lifecycleConfigPath).migrations) &&
      !input.preflight.hasLocalWorkflows
    ) {
      previousWorkflowVersionId = await activeWorkflowVersionForRemoval({
        runWrangler,
        configPath,
        workerName,
        accountId,
      });
    }
    deduplicateGeneratedCompatibilityFlags(lifecycleConfigPath, configPath);
    await assertCloudflareDurableObjectLifecycleSupported({
      runWrangler,
      configPath: lifecycleConfigPath,
      workerName,
      accountId,
      allowPendingAtomicMigration: atomic,
    });
  } catch (error) {
    log.error(getErrorMessage(error));
    return exit(1);
  }

  if (
    !(await validateCloudflarePostBuildEnv({
      preparedConfigPath: native?.configPath,
      root,
      configPath,
      accountId,
      apiBaseUrl,
      workerName,
      schemaFacts,
      authEnabled,
      existingWorker,
      approvedHandoffKv,
      flagshipAppId,
      deps,
      assertUploaderStillPinned,
    }))
  ) {
    return exit(1);
  }

  // This backend never creates the Better Auth tables at runtime, so the checked-in D1
  // migrations must produce the schema the build generated.
  if (authEnabled && dialect === 'sqlite') {
    try {
      await validateAuthMigrationSchema(root, migrations);
    } catch (err) {
      log.error(
        [
          'deploy: --platform cloudflare cannot verify the Void-managed Better Auth schema.',
          'The managed platform creates these tables at runtime (POST /__void/migrate/auth)',
          'after deploy; this self-host backend only applies checked-in db/migrations/*.sql, so',
          'they must already produce the Better Auth schema — tables, columns, and the primary',
          'keys, unique constraints and foreign keys it declares:',
          `  ${getErrorMessage(err)}`,
          ...(err instanceof SqliteMigrationError
            ? [
                'Repair the unapplied migration named above, then rerun deploy.',
                '`void db generate` diffs snapshots and cannot repair existing invalid SQL.',
              ]
            : [
                '`void db generate` includes the production Better Auth schema automatically.',
                'Run it, review and commit the generated migration, then rerun deploy.',
              ]),
        ].join('\n'),
      );
      return exit(1);
    }
  }

  // Nothing remote has changed yet, so a failed migration gate leaves no half-migrated account.
  let d1MigrateToken: string | undefined;
  if (desired.d1 || desired.hyperdrive) {
    // The managed deploy's gates (schema drift, journal coherence, destructive SQL) run even with
    // no migrations, since a schema without migrations is drift too.
    try {
      assertRemoteMigrationsDeployable(root, dialect, migrationsDir, migrations);
    } catch (err) {
      log.error(getErrorMessage(err));
      return exit(1);
    }

    // A D1 database used only for queries or auth may have no migrations folder at all.
    if (desired.d1 && migrations.length > 0) {
      // A missing `migrations_dir` defaults to `./migrations`, which may be an unrelated folder.
      const migrateConfig = parseRootWranglerConfig(configPath);
      const d1MigrationsDir = readStoredResourceName(
        migrateConfig,
        'd1_databases',
        desired.d1.binding,
        'migrations_dir',
      );
      if (!d1MigrationsDir) {
        log.error(
          [
            `deploy: D1 binding ${desired.d1.binding} has no "migrations_dir" in ${configPath}.`,
            'Refusing to run `wrangler d1 migrations apply` — wrangler would default to',
            '`./migrations` (relative to the config) and apply an unrelated folder to your',
            'remote database, or error. Automatic provisioning should have set this field;',
            'rerun `void deploy --platform cloudflare`, or add it yourself.',
          ].join('\n'),
        );
        return exit(1);
      }
      // The apply resolves its target by the first entry whose id, database_name or binding
      // matches the token, so use a token that resolves only to the validated binding.
      const migrateTarget = resolveD1MigrateTarget(migrateConfig, desired.d1.binding);
      if (!migrateTarget.ok) {
        log.error(
          [
            `deploy: cannot safely run D1 migrations for binding ${desired.d1.binding} — ${migrateTarget.reason}`,
            'wrangler resolves `d1 migrations apply <name>` by first-matching the name against',
            "each entry's database_name OR binding, so an ambiguous token could migrate a",
            'different database than the one validated. Give each D1 database a unique',
            'database_name (and binding), then rerun.',
          ].join('\n'),
        );
        return exit(1);
      }

      // The apply reads its database id from this post-build config; a build that rewrote it
      // would redirect the remote migration to another database.
      const { field: d1Field, idField: d1IdField } = DEPLOY_BINDING_IDENTITY_FIELDS.d1;
      const pinnedD1Id = bindingIdentitySnapshot.get(
        bindingIdentityKey(d1Field, desired.d1.binding),
      );
      const postBuildD1Id = readStoredResourceName(
        migrateConfig,
        d1Field,
        desired.d1.binding,
        d1IdField,
      );
      if (pinnedD1Id !== undefined && postBuildD1Id !== pinnedD1Id) {
        log.error(
          [
            `deploy: the ${desired.d1.binding} D1 database identity changed between validation and the remote migrate.`,
            `Refusing to run \`wrangler d1 migrations apply\` — the build rewrote ${d1IdField} in ${configPath}`,
            `(validated ${JSON.stringify(pinnedD1Id)}, now ${JSON.stringify(postBuildD1Id)}), which would redirect this`,
            'privileged remote migration to a different database. Rebuild from a clean checkout, then rerun.',
          ].join('\n'),
        );
        return exit(1);
      }

      // The files the apply will read must equal the validated set; a stray `seed.sql` matches
      // its `*.sql` glob but not the gates.
      const applyCheck = await checkWranglerMigrationApplySet(
        configPath,
        migrateConfig,
        desired.d1.binding,
        d1MigrationsDir,
        migrations,
        relative(root, migrationsDir),
      );
      if (!applyCheck.ok) {
        log.error(applyCheck.reason);
        return exit(1);
      }
      d1MigrateToken = migrateTarget.token;
    }
  }

  const generatedConfigPath = native?.configPath ?? resolveGeneratedDeployConfigPathDefault(root);
  if (!native) {
    // Wrangler uploads the build's asset folder with only its .assetsignore to go by. cf uploads
    // a staged copy that already leaves these files out.
    const assets = record(parseRootWranglerConfig(generatedConfigPath).assets)?.directory;
    const assetsDirectory =
      typeof assets === 'string' ? resolve(dirname(generatedConfigPath), assets) : undefined;
    if (assetsDirectory && existsSync(assetsDirectory)) {
      appendCloudflareAssetsIgnore(assetsDirectory, PRIVATE_PROJECT_FILES);
    }
  }
  let astroImages: { binding: string } | undefined;
  if (astroConfig) {
    const canonical = readGeneratedWranglerConfigFile(generatedConfigPath);
    const images = record(astroConfig.images);
    if (canonical.images === undefined && typeof images?.binding === 'string') {
      const owner = findBindingNameOwner(canonical, 'images', images.binding);
      if (owner) {
        throw new Error(
          `Astro Images binding ${images.binding} conflicts with the ${owner} binding of the same name.`,
        );
      }
      astroImages = { binding: images.binding };
    }

    // Astro mirrors its generated session binding into previews. Match the two declarations
    // to identify the adapter's ID-less KV binding without importing the previews settings.
    const previewKv = record(astroConfig.previews)?.kv_namespaces;
    const session =
      Array.isArray(astroConfig.kv_namespaces) && Array.isArray(previewKv)
        ? astroConfig.kv_namespaces
            .map(record)
            .find(
              (entry) =>
                typeof entry?.binding === 'string' &&
                entry.id === undefined &&
                previewKv.some((preview) => record(preview)?.binding === entry.binding),
            )?.binding
        : undefined;
    const sessionKey =
      typeof session === 'string' ? bindingIdentityKey('kv_namespaces', session) : undefined;
    const needsSession = sessionKey !== undefined && !bindingIdentitySnapshot.has(sessionKey);
    if (existingWorker && (astroImages || needsSession)) {
      throw new Error(
        'Astro requires new session or Images bindings. Disable those adapter features during the existing Worker handoff, then enable them on a later deploy.',
      );
    }
    if (needsSession && typeof session === 'string') {
      if (canonical.compliance_region !== astroComplianceRegion) {
        throw new Error('The Cloudflare compliance region changed during the Astro build.');
      }
      if (session === astroImages?.binding) {
        throw new Error(`Astro session and Images bindings both use the name ${session}.`);
      }
      if (
        !verifyCloudflareDeployArtifact(root, {
          ...input.preflight.verification,
          requiredSecretNames: schemaFacts.requiredKeys,
        }) ||
        !assertUploaderStillPinned()
      ) {
        return exit(1);
      }
      await provisionCloudflareResources(
        root,
        configPath,
        { kvNamespaces: [{ binding: session, title: `${workerName}-astro-session` }], queues: [] },
        {
          accountId,
          runWrangler: createCloudflareProvisionRunner(deps),
          log: { info: (message) => log.info(message), warn: (message) => log.warn(message) },
        },
      );
      const id = readStoredResourceName(
        parseRootWranglerConfig(configPath),
        'kv_namespaces',
        session,
        'id',
      );
      if (!isRealKvId(id)) {
        throw new Error(
          `Astro session binding ${session} has no KV namespace ID after provisioning.`,
        );
      }
      // Keep every pre-build pin and add only the identity reconciled by Void.
      bindingIdentitySnapshot.set(sessionKey, id);
    }
  }
  const prepareBuildOutput = async () => {
    const output =
      native?.output ??
      (frameworkPreset?.cloudflareArtifact === 'worker-output'
        ? await prepareCfFrameworkBuildOutput({
            projectRoot: root,
            configPath: generatedConfigPath,
            accountId,
            astroImages,
          })
        : await prepareCfBuildOutput(dirname(generatedConfigPath), accountId, undefined, root));
    if (
      output &&
      frameworkPreset !== undefined &&
      (voidConfig.inference?.appType ?? 'framework') === 'framework'
    ) {
      output.forwardAssetRedirects = true;
    }
    return output;
  };
  await native?.output.verifySettings?.();
  const outputDirs = detectedFramework ? undefined : resolveBuildOutputDirs(root);
  const builtMiddleware = outputDirs && readBuiltMiddleware(outputDirs.serverDir);
  if (outputDirs && builtMiddleware) {
    const { scan } = await analyzeApplication(root, { config: voidConfig, environment: 'prod' });
    const note = noteMiddlewareStarts({
      middleware: builtMiddleware,
      pages: scan.pages,
      config: voidConfig,
      clientDir: outputDirs.clientDir,
      runsForStoredPages: true,
    });
    if (note) {
      log.info(note);
    }
  }
  if (native) {
    await reportBuildSize(native.output.directory);
  } else if (stagesBuildOutput) {
    // Validate the exact upload format before changing a remote database or secret.
    const preflight = await prepareBuildOutput();
    if (!preflight) {
      log.error('deploy: Void could not prepare the built Worker for deployment.');
      return exit(1);
    }
    try {
      await reportBuildSize(preflight.directory);
    } finally {
      await preflight.dispose();
    }
  }
  return {
    calledBy,
    migrations,
    d1MigrateToken,
    generatedConfigPath,
    previousWorkflowVersionId,
    preparedConfigPath: native?.configPath,
    async prepareBuildOutput() {
      const output = await prepareBuildOutput();
      if (output) {
        input.retainOutput(output);
      }
      return output;
    },
  };
}
