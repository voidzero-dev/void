import { recordInstallationStep } from '@void/platform';
import type { createPlatformWorkerConfigs, PlatformInstallationManifest } from '@void/platform';
import { readWorkerLiveVersion, recordWorkerLiveVersion } from './platform-installer-cutover.ts';
import { writePlatformTiming } from './platform-installer-process.ts';
import {
  recordResource,
  recordProvisionIntent,
  inventoryUnmanagedPlatformWorkerTraffic,
  mergePlatformWorkerTrafficConfig,
} from './platform-installer-resources.ts';
import {
  platformWorkerSecretPayload,
  platformWorkerSecretPolicy,
  PROXY_PLATFORM_KEY_STEP,
  secretCheckpoint,
} from './platform-installer-secrets.ts';
import type {
  InstallationCheckpointWriter,
  InstallerClient,
  PlatformInstallerDependencies,
  PlatformWorkerDeploymentOptions,
  PlatformInstallationSecrets,
  PlatformInstallRunState,
  PlatformWorkerKey,
  PlatformWorkerSecretUpdateIntent,
} from './platform-installer-types.ts';
import type { runPlatformWrangler } from './platform-installer-workers.ts';
import {
  deployPlatformWorker,
  nextWorkerCutoverGeneration,
  platformWorkerResourceKey,
  platformWorkerTrafficCallbacks,
  recordWorkerCutoverStage,
  recordWorkerSecretUpdateState,
  recordWorkerUnsafeTraffic,
  uploadPlatformWorkerLiveVersion,
} from './platform-installer-workers.ts';
import type { PlatformInstallPlan, PlatformInstallPlanAction } from './platform-plan.ts';
import { writeInstallationManifest, writePendingInstallationSecrets } from './platform-registry.ts';
import type { platformManagedWorkerTraffic } from './platform-traffic.ts';
import { recordPlatformWorkerTraffic } from './platform-traffic.ts';

/**
 * Starts the next deploy of the Workers. New credentials are first saved on this computer without the
 * deploy's number, then the installation record gets the number, then the saved credentials do. This
 * computer can continue wherever the command stops. Only an update from another computer that the
 * record names first takes precedence.
 */
export async function beginWorkerCutover(
  state: PlatformInstallRunState,
  client: InstallerClient,
  writeRemoteInstallationCheckpoint: InstallationCheckpointWriter,
  now: () => string,
): Promise<void> {
  const generation = nextWorkerCutoverGeneration(state.manifest);
  state.workerCutoverGeneration = generation;
  if (!state.workerSecretUpdateIntent) {
    return;
  }
  const saveIntent = (intent: PlatformWorkerSecretUpdateIntent) => {
    state.workerSecretUpdateIntent = intent;
    writePendingInstallationSecrets(state.manifest, secretCheckpoint(state.secrets, intent));
  };
  const intent = state.workerSecretUpdateIntent;
  saveIntent({ ...intent, generation: null });
  state.manifest = recordWorkerSecretUpdateState(
    state.manifest,
    generation,
    'pending',
    intent.id,
    now(),
  );
  writeInstallationManifest(state.manifest);
  await writeRemoteInstallationCheckpoint(client, state.plan, state.manifest);
  saveIntent({ ...intent, generation });
}

/** The other Workers a Worker binds. Cloudflare refuses its upload until they exist. */
function platformWorkerBindingTargets(config: Record<string, unknown>): ReadonlyArray<string> {
  const services = (config.services ?? []) as ReadonlyArray<{ service: string }>;
  const tailConsumers = (config.tail_consumers ?? []) as ReadonlyArray<{ service: string }>;
  const namespaces = (config.dispatch_namespaces ?? []) as ReadonlyArray<{
    outbound?: { service: string };
  }>;
  return [
    ...services.map((binding) => binding.service),
    ...tailConsumers.map((binding) => binding.service),
    ...namespaces.flatMap((binding) => (binding.outbound ? [binding.outbound.service] : [])),
  ];
}

/**
 * Order Workers so each comes after the Workers it binds, keeping the given
 * order otherwise. New Workers deploy in this order, and activation follows it.
 */
export function orderPlatformWorkersByBindings(
  keys: ReadonlyArray<PlatformWorkerKey>,
  configs: ReturnType<typeof createPlatformWorkerConfigs>,
): ReadonlyArray<PlatformWorkerKey> {
  const keyByName = new Map(keys.map((key) => [String(configs[key].name), key]));
  const bound = keys.map((key) =>
    platformWorkerBindingTargets(configs[key]).flatMap((name) => {
      const target = keyByName.get(name);
      return target && target !== key ? [target] : [];
    }),
  );
  const ordered: Array<PlatformWorkerKey> = [];
  while (ordered.length < keys.length) {
    const next = keys.find(
      (key, index) =>
        !ordered.includes(key) && bound[index].every((target) => ordered.includes(target)),
    );
    if (!next) {
      throw new Error('platform: The platform Worker bindings form a cycle.');
    }
    ordered.push(next);
  }
  return ordered;
}

export function platformWorkerAction(
  workerActions: ReadonlyArray<PlatformInstallPlanAction>,
  key: PlatformWorkerKey,
): PlatformInstallPlanAction {
  const resourceKey = platformWorkerResourceKey(key);
  const action = workerActions.find((entry) => entry.key === resourceKey);
  if (!action) {
    throw new Error(`platform: The plan is missing the ${resourceKey} Worker action.`);
  }
  return action;
}

/** Deploy callbacks shared by the upload and enable phases for one platform Worker. */
export function platformWorkerDeployCallbacks(input: {
  readonly client: InstallerClient;
  readonly plan: PlatformInstallPlan;
  readonly zoneId: string;
  readonly ids: { [k: string]: string };
  readonly key: PlatformWorkerKey;
  readonly action: PlatformInstallPlanAction;
  readonly generation: number;
  readonly provisionsDurableObject?: boolean;
  readonly now: () => string;
  readonly readManifest: () => PlatformInstallationManifest;
  readonly writeManifest: (manifest: PlatformInstallationManifest) => Promise<void>;
  readonly checkpoint: (update: () => Promise<void>, safetyRecovery?: boolean) => Promise<void>;
}): Pick<
  PlatformWorkerDeploymentOptions,
  | 'readCloudflare'
  | 'onStaged'
  | 'onTrafficPublished'
  | 'onUnsafeTraffic'
  | 'publishCustomDomains'
  | 'publishRoutes'
  | 'inspectNewWorker'
  | 'retainNewWorker'
> {
  const {
    client,
    plan,
    zoneId,
    ids,
    key,
    action,
    generation,
    now,
    readManifest,
    writeManifest,
    checkpoint,
  } = input;
  return {
    readCloudflare: (path) => client.request(path),
    onStaged: async (previousVersionId, stagedVersionId, previousTriggers) => {
      await checkpoint(async () => {
        const completedAt = now();
        let next = recordWorkerCutoverStage(
          readManifest(),
          generation,
          key,
          previousVersionId,
          stagedVersionId,
          action.name,
          previousTriggers,
          completedAt,
        );
        // Save roll-forward intent with the version id, before Cloudflare can activate it.
        if (input.provisionsDurableObject) {
          next = recordInstallationStep(
            next,
            {
              key: `worker-scheduler-migration:${generation}`,
              resultHash: 'SecurityScanScheduler',
              completedAt,
            },
            completedAt,
          );
        }
        await writeManifest(next);
      });
    },
    onTrafficPublished: async () => {
      const [customDomains, routes] = await Promise.all([
        client.listWorkerDomains(plan.account.id),
        zoneId ? client.listWorkerRoutes(zoneId) : Promise.resolve([]),
      ]);
      await checkpoint(async () => {
        const manifest = readManifest();
        const next = recordPlatformWorkerTraffic(
          manifest,
          action.name,
          { customDomains, routes },
          now(),
        );
        if (JSON.stringify(next.resources) !== JSON.stringify(manifest.resources)) {
          await writeManifest(next);
        }
      });
    },
    onUnsafeTraffic: async () => {
      await checkpoint(async () => {
        await writeManifest(
          recordWorkerUnsafeTraffic(readManifest(), generation, key, action.name, now()),
        );
      }, true);
    },
    ...platformWorkerTrafficCallbacks({
      client,
      accountId: plan.account.id,
      ids,
      key,
      workerName: action.name,
      readManifest,
    }),
    publishRoutes: async (workerName, patterns) => {
      if (zoneId) {
        await client.publishWorkerRoutesSafely(zoneId, workerName, patterns);
      } else if (patterns.length > 0) {
        throw new Error('platform: Cannot publish zone routes in workers.dev mode.');
      }
    },
  };
}

export async function uploadInstallationWorkers(input: {
  readonly state: PlatformInstallRunState;
  readonly dependencies: PlatformInstallerDependencies;
  readonly provisionsDurableObject?: boolean;
  readonly recoveringUnsafeTraffic: boolean;
  readonly workerActions: ReadonlyArray<PlatformInstallPlanAction>;
  readonly workerKeys: ReadonlyArray<PlatformWorkerKey>;
  readonly workerDeploymentSecrets: PlatformInstallationSecrets;
  readonly zoneId: string;
  readonly now: () => string;
  readonly writeRemoteInstallationCheckpoint: InstallationCheckpointWriter;
  readonly configs: ReturnType<typeof createPlatformWorkerConfigs>;
  /**
   * The configs each Worker serves once traffic opens. With them, each Worker's
   * live version uploads after its staged version deploys, for activation to promote.
   */
  readonly liveConfigs?: ReturnType<typeof createPlatformWorkerConfigs>;
  readonly previousConfigs: ReturnType<typeof createPlatformWorkerConfigs>;
  readonly cloudflareApiBaseUrl: string;
  readonly preserveDisabled: boolean;
  readonly managedRoutes: ReturnType<typeof platformManagedWorkerTraffic>['routes'];
  readonly previousPublicEndpoints: boolean;
  readonly ids: { [k: string]: string };
  readonly runPinnedPlatformWrangler: typeof runPlatformWrangler;
}): Promise<void> {
  const {
    state,
    dependencies,
    recoveringUnsafeTraffic,
    workerActions,
    workerKeys,
    workerDeploymentSecrets,
    zoneId,
    now,
    writeRemoteInstallationCheckpoint,
    configs,
    liveConfigs,
    previousConfigs,
    cloudflareApiBaseUrl,
    preserveDisabled,
    managedRoutes,
    previousPublicEndpoints,
    ids,
    runPinnedPlatformWrangler,
  } = input;
  const { plan, workerSecretUpdateIntent, workerCutoverGeneration, workerRollbacks } = state;

  // Uploads overlap, two at a time. Updated Workers activate in order once every
  // upload succeeded; a new Worker's create activates it, so it starts once the
  // new Workers it binds exist.
  const parallelWorkerUploads =
    !dependencies.deployWorker &&
    !workerSecretUpdateIntent &&
    !recoveringUnsafeTraffic &&
    workerActions.length === workerKeys.length;
  let workerManifestQueue = Promise.resolve();
  let workerManifestFailed = false;
  let workerManifestFailure: unknown;
  const checkpointWorkerManifest = (
    update: () => Promise<void>,
    safetyRecovery = false,
  ): Promise<void> => {
    if (!parallelWorkerUploads) {
      return update();
    }
    const result = workerManifestQueue.then(async () => {
      if (workerManifestFailed && !safetyRecovery) {
        throw workerManifestFailure;
      }
      try {
        await update();
      } catch (error) {
        workerManifestFailed = true;
        workerManifestFailure = error;
        throw error;
      }
    });
    workerManifestQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
  const writeManifest = async (next: PlatformInstallationManifest): Promise<void> => {
    state.manifest = next;
    writeInstallationManifest(next);
    await writeRemoteInstallationCheckpoint(dependencies.client, plan, next);
  };
  // The process runner lets two Worker uploads run together and any other
  // Cloudflare command run only alone, and refuses the rest. Tasks overlap, so
  // queue each command here until the runner can take it.
  let uploadsRunning = 0;
  let commandRunning = false;
  let uploadFailure: unknown;
  let providerWaiters: Array<() => void> = [];
  // Claims run synchronously, so no other waiter can take the same opening.
  const claimProvider = async (claim: () => boolean): Promise<void> => {
    while (!claim()) {
      await new Promise<void>((resolve) => {
        providerWaiters.push(resolve);
      });
    }
  };
  const wakeProviderWaiters = () => {
    const waiters = providerWaiters;
    providerWaiters = [];
    for (const wake of waiters) {
      wake();
    }
  };
  const acquireUploadSlot = async (): Promise<(failure?: unknown) => void> => {
    await claimProvider(() => {
      if (uploadFailure !== undefined) {
        return true;
      }
      if (commandRunning || uploadsRunning === 2) {
        return false;
      }
      uploadsRunning++;
      return true;
    });
    if (uploadFailure !== undefined) {
      // oxlint-disable-next-line typescript/only-throw-error -- Forward the captured upload failure to the next waiter.
      throw uploadFailure;
    }
    return (failure) => {
      uploadFailure ??= failure;
      uploadsRunning--;
      wakeProviderWaiters();
    };
  };
  // Uploads already hold a slot; every other command waits to run alone.
  const runAlongsideUploads: typeof runPlatformWrangler = async (operation, ...rest) => {
    if (operation.type === 'versions.upload' || operation.type === 'worker.deploy') {
      return runPinnedPlatformWrangler(operation, ...rest);
    }
    await claimProvider(() => {
      if (commandRunning || uploadsRunning > 0) {
        return false;
      }
      commandRunning = true;
      return true;
    });
    try {
      return await runPinnedPlatformWrangler(operation, ...rest);
    } finally {
      commandRunning = false;
      wakeProviderWaiters();
    }
  };
  const workerReady = (parallelWorkerUploads ? workerKeys : []).map(() => {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    return { promise, resolve, reject };
  });
  const uploadBatch = Promise.all(workerReady.map((ready) => ready.promise)).then(
    () => ({ error: null }),
    (error: unknown) => ({ error }),
  );
  const workerManagedRoutes = (workerName: string) =>
    preserveDisabled
      ? []
      : managedRoutes.filter((route) => route.script === workerName).map((route) => route.pattern);
  const deployOneWorker = async (
    key: PlatformWorkerKey,
    waitForPriorWorker?: () => Promise<void>,
    onReadyForActivation?: () => Promise<void>,
  ): Promise<ReadonlyArray<unknown>> => {
    dependencies.onProgress?.(`Deploying the ${key} service`);
    let workerStepStarted = performance.now();
    const markWorkerStep = (step: string) => {
      writePlatformTiming(`worker ${key} ${step}`, workerStepStarted);
      workerStepStarted = performance.now();
    };
    const action = platformWorkerAction(workerActions, key);
    const workerSecrets = await platformWorkerSecretPayload(
      key,
      workerDeploymentSecrets,
      plan.account.id,
      zoneId,
      action.action !== 'create',
    );
    await checkpointWorkerManifest(async () => {
      const intended = recordProvisionIntent(state.manifest, action, now());
      if (intended !== state.manifest) {
        await writeManifest(intended);
      }
    });
    const preservedRoutes = dependencies.deployWorker
      ? []
      : action.action === 'create'
        ? []
        : await inventoryUnmanagedPlatformWorkerTraffic(dependencies.client, plan, action.name);
    markWorkerStep('traffic inventory');
    const workerConfig = mergePlatformWorkerTrafficConfig(configs[key], preservedRoutes);
    const previousWorkerConfig = mergePlatformWorkerTrafficConfig(
      previousConfigs[key],
      preservedRoutes,
    );
    const rollback = dependencies.deployWorker
      ? await dependencies.deployWorker(workerConfig, workerSecrets, previousWorkerConfig)
      : await deployPlatformWorker(workerConfig, workerSecrets, {
          ...platformWorkerDeployCallbacks({
            client: dependencies.client,
            plan,
            zoneId,
            ids,
            key,
            action,
            generation: workerCutoverGeneration,
            provisionsDurableObject: input.provisionsDurableObject,
            now,
            readManifest: () => state.manifest,
            writeManifest,
            checkpoint: checkpointWorkerManifest,
          }),
          apiBaseUrl: cloudflareApiBaseUrl,
          operatorApiToken: dependencies.operatorApiToken,
          ...(parallelWorkerUploads
            ? { acquireUploadSlot, onReadyForActivation, waitForPriorWorker }
            : {}),
          managedRoutes: workerManagedRoutes(action.name),
          preservedRoutes,
          previousConfig: previousWorkerConfig,
          provisionsDurableObject: input.provisionsDurableObject,
          previousPublicEndpoints,
          ...(dependencies.replaceOutsideChanges?.includes(action.name)
            ? { replaceOutsideChanges: true }
            : {}),
          runner: parallelWorkerUploads ? runAlongsideUploads : runPinnedPlatformWrangler,
          secretPolicy: platformWorkerSecretPolicy(key, workerDeploymentSecrets, plan),
          workerExisted: action.action !== 'create',
        });
    markWorkerStep('deploy');
    if (rollback) {
      workerRollbacks.push(rollback);
    }
    await checkpointWorkerManifest(async () => {
      let recorded = recordResource(state.manifest, action, action.name, 'created', now());
      // The proxy now holds its derived keys, so later upgrades need the root only to replace them.
      if (key === 'proxy') {
        recorded = recordInstallationStep(
          recorded,
          { completedAt: now(), key: PROXY_PLATFORM_KEY_STEP, resultHash: 'completed' },
          now(),
        );
      }
      if (
        rollback ||
        dependencies.deployWorker ||
        JSON.stringify(recorded.resources) !== JSON.stringify(state.manifest.resources) ||
        recorded.steps.length !== state.manifest.steps.length
      ) {
        await writeManifest(recorded);
      }
    });
    markWorkerStep('record');
    return preservedRoutes;
  };
  const revalidationStarted = performance.now();
  await dependencies.revalidateBeforeWorkerDeploy(
    state.manifest,
    workerKeys.map((key) => platformWorkerAction(workerActions, key)),
  );
  writePlatformTiming('workers revalidate', revalidationStarted);
  if (parallelWorkerUploads) {
    const tasks: Array<Promise<ReadonlyArray<unknown>>> = [];
    // Workers created earlier in the order, by name, settled once each upload ends.
    const createdWorkers = new Map<string, Promise<void>>();
    for (const [index, key] of workerKeys.entries()) {
      const priorWorker = tasks.at(-1);
      const ready = workerReady[index];
      // Cloudflare refuses any upload that binds a Worker before it exists.
      const boundWorkersCreated = platformWorkerBindingTargets(configs[key]).flatMap((name) => {
        const created = createdWorkers.get(name);
        return created ? [created] : [];
      });
      if (platformWorkerAction(workerActions, key).action === 'create') {
        createdWorkers.set(String(configs[key].name), ready.promise);
      }
      const task = Promise.all(boundWorkersCreated).then(() =>
        deployOneWorker(
          key,
          priorWorker ? async () => void (await priorWorker) : undefined,
          async () => {
            ready.resolve();
            const batch = await uploadBatch;
            if (batch.error !== null) {
              // oxlint-disable-next-line typescript/only-throw-error -- Forward the original rejection into the completion promise.
              throw batch.error;
            }
          },
        ),
      );
      task.then(
        () => ready.resolve(),
        (error: unknown) => ready.reject(error),
      );
      tasks.push(task);
    }
    const staged = await Promise.allSettled(tasks);
    const stagedFailure = staged.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (stagedFailure) {
      throw stagedFailure.reason;
    }
    // Every task succeeded, so this resolves at once.
    const preservedRoutes = await Promise.all(tasks);
    if (liveConfigs) {
      // Every staged version is active, so each live version can leave out the
      // migrations its staged version ran, and every Worker it binds exists.
      const live = await Promise.allSettled(
        workerKeys.map(async (key, index) => {
          const workerName = platformWorkerAction(workerActions, key).name;
          const recorded = readWorkerLiveVersion(state.manifest, key);
          const liveVersion = await uploadPlatformWorkerLiveVersion(
            mergePlatformWorkerTrafficConfig(liveConfigs[key], preservedRoutes[index]),
            {
              acquireUploadSlot,
              managedRoutes: workerManagedRoutes(workerName),
              readCloudflare: (path) => dependencies.client.request(path),
              recorded,
              runner: runAlongsideUploads,
            },
          );
          if (liveVersion && liveVersion !== recorded) {
            await checkpointWorkerManifest(async () => {
              await writeManifest(
                recordWorkerLiveVersion(
                  state.manifest,
                  workerCutoverGeneration,
                  key,
                  liveVersion,
                  workerName,
                  now(),
                ),
              );
            });
          }
        }),
      );
      const liveFailure = live.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      if (liveFailure) {
        throw liveFailure.reason;
      }
    }
  } else {
    for (const key of workerKeys) {
      await deployOneWorker(key);
    }
  }
}
