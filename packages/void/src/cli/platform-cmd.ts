import type { PlatformDiscoveryDocument, PlatformInstallationManifest } from '@void/platform';
import { cfAccessHeaders } from '../shared/cf-access.ts';
import { ensurePlatformAccessToken, isCloudflareAccessChallenge } from './cf-access.ts';
import { isCancel, log, select, text } from './interactive-prompts.ts';
import { printSuccess, formatUrl, pc } from './output.ts';
import type { PlatformArgs } from './platform-args.ts';
import { PlatformDisabledError, readPlatformDiscoveryResponse } from './platform-discovery.ts';
import { platformFeatureStates } from './platform-features.ts';
import {
  getActivePlatformConnection,
  listPlatformConnections,
  normalizePlatformApiUrl,
  savePlatformConnection,
  selectPlatformConnection,
  listInstallationManifests,
  platformConnectionSlug,
} from './platform-registry.ts';
import type { PlatformConnection } from './platform-registry.ts';

function normalizePlatformInputUrl(input: string): string {
  const value = input.trim();
  const protocol = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/?$/i.test(value)
    ? 'http'
    : 'https';
  return normalizePlatformApiUrl(value.includes('://') ? value : `${protocol}://${value}`);
}

export async function discoverPlatform(
  input: string,
  fetcher: typeof fetch = fetch,
): Promise<PlatformDiscoveryDocument> {
  const apiUrl = normalizePlatformInputUrl(input);
  ensurePlatformAccessToken(apiUrl);
  const request = () =>
    fetcher(`${apiUrl}/.well-known/void-platform`, {
      headers: { Accept: 'application/json', ...cfAccessHeaders(process.env, apiUrl) },
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
  let response = await request();
  if (isCloudflareAccessChallenge(response)) {
    await response.body?.cancel();
    ensurePlatformAccessToken(apiUrl, true);
    response = await request();
  }
  return readPlatformDiscoveryResponse(apiUrl, response);
}

export async function promptPlatformUrl(): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new Error('platform: A platform URL is required in non-interactive mode.');
  }
  const value = await text({
    message: 'Void platform API URL:',
    placeholder: 'platform.example.com',
    validate: (input) => {
      if (!input) {
        return 'Enter a platform URL.';
      }
      try {
        normalizePlatformInputUrl(input);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
  });
  if (isCancel(value) || typeof value === 'symbol') {
    throw new Error('platform: Cancelled.');
  }
  return value;
}

async function resolveConnection(
  selector: string,
  interactive = process.stdin.isTTY,
): Promise<PlatformConnection> {
  if (selector) {
    return selectPlatformConnection(selector);
  }
  const connections = listPlatformConnections();
  if (connections.length === 0) {
    throw new Error('platform: No platforms configured. Run `void connect <url>`.');
  }
  if (connections.length === 1) {
    return selectPlatformConnection(connections[0].id);
  }
  if (!interactive) {
    throw new Error(
      'platform: Multiple platforms are configured; specify a slug, name, ID, or URL.',
    );
  }
  const picked = await select({
    message: 'Select a Void platform:',
    options: connections.map((connection) => ({
      label: connection.displayName,
      hint: connection.apiUrl,
      value: connection.id,
    })),
  });
  if (isCancel(picked)) {
    throw new Error('platform: Cancelled.');
  }
  return selectPlatformConnection(String(picked));
}

function showPlatform(
  connection: PlatformConnection,
  installations: ReadonlyArray<PlatformInstallationManifest>,
): void {
  const slug = platformConnectionSlug(connection, installations);
  console.log(`  ${pc.bold(connection.displayName)}${slug ? ` ${pc.dim(`(${slug})`)}` : ''}`);
  console.log(`    ${formatUrl(connection.apiUrl)}`);
  if (connection.applicationDomain) {
    console.log(
      connection.applicationDomain.endsWith('.workers.dev')
        ? '    apps: workers.dev (testing)'
        : `    apps: *.${connection.applicationDomain}`,
    );
  }
}

export function saveDiscoveredPlatform(discovery: PlatformDiscoveryDocument): PlatformConnection {
  return savePlatformConnection({
    accountId: null,
    apiUrl: discovery.apiUrl,
    applicationDomain: discovery.applicationDomain,
    displayName: discovery.displayName,
    installationId: discovery.installationId,
    kind: discovery.installationId ? 'installed' : 'connected',
    proxyUrl: discovery.proxyUrl,
  });
}

export async function runPlatformCommand(_root: string, args: PlatformArgs): Promise<void> {
  if (args.subcommand === 'config') {
    if ('configGroup' in args) {
      const { runPlatformPlansConfig } = await import('./platform-plans-config.ts');
      await runPlatformPlansConfig(args);
      return;
    }
    const { runPlatformAuthConfig } = await import('./platform-auth-config.ts');
    await runPlatformAuthConfig(args);
    return;
  }
  if (args.subcommand === 'list') {
    const connections = listPlatformConnections();
    if (connections.length === 0) {
      log.info('No platforms configured. Run `void connect <url>`.');
      return;
    }
    const active = getActivePlatformConnection();
    const installations = listInstallationManifests();
    if (active) {
      console.log(pc.blue(pc.bold('Currently selected platform:')));
      showPlatform(active, installations);
    } else {
      console.log('No platform selected.');
    }
    const others = connections.filter((connection) => connection.id !== active?.id);
    if (others.length > 0) {
      console.log('');
      console.log(pc.blue(pc.bold('Other platforms:')));
      for (const [index, connection] of others.entries()) {
        if (index > 0) {
          console.log('');
        }
        showPlatform(connection, installations);
      }
      console.log('');
      console.log(pc.gray('run `void platform use <id>` to select one'));
    }
    return;
  }

  if (args.subcommand === 'use') {
    const connection = await resolveConnection(args.selector);
    printSuccess(`Using ${pc.bold(connection.displayName)} (${connection.apiUrl}).`);
    return;
  }

  if (args.subcommand === 'status') {
    const local = args.selector
      ? listInstallationManifests().find(
          (manifest) => manifest.id === args.selector && manifest.status !== 'uninstalled',
        )
      : undefined;
    // The picker draws on stdout, which `--json` keeps for the result.
    const connection = local
      ? null
      : await resolveConnection(args.selector, process.stdin.isTTY && !args.json);
    const saved =
      local ??
      (connection?.installationId
        ? listInstallationManifests().find((manifest) => manifest.id === connection.installationId)
        : undefined);
    if (saved && !args.json) {
      showSavedInstallationStatus(saved);
    }
    if (args.check) {
      if (!saved) {
        throw new Error(
          'platform: --check reads the installation in your Cloudflare account, so it needs an installation saved on this machine. Recover it with `void platform discover`.',
        );
      }
      await checkSavedInstallation(saved);
    }
    const apiUrl = local?.endpoints.apiUrl ?? connection?.apiUrl;
    if (!apiUrl) {
      if (args.json) {
        printPlatformStatusJson({ traffic: 'unknown', apiUrl: null, saved });
        return;
      }
      log.info('No verified API endpoint is saved yet. Live traffic availability is unknown.');
      return;
    }
    let discovery: PlatformDiscoveryDocument;
    try {
      discovery = await discoverPlatform(apiUrl);
    } catch (error) {
      if (error instanceof PlatformDisabledError && !error.maintenance) {
        if (args.json) {
          printPlatformStatusJson({ traffic: 'disabled', apiUrl, saved });
          return;
        }
        console.log('Platform: disabled (API and application traffic are paused).');
        if (!saved?.operation) {
          console.log(`Enable it: void platform enable${saved ? ` ${saved.id}` : ''}`);
        }
        return;
      }
      if (saved && !args.json) {
        log.info(
          'Live availability could not be confirmed. The saved checkpoint above may be out of date.',
        );
      }
      if (error instanceof PlatformDisabledError) {
        throw new Error(
          `platform: Traffic at ${apiUrl} is paused for an upgrade or repair. Check again when it finishes.`,
          { cause: error },
        );
      }
      throw error;
    }
    if (args.json) {
      printPlatformStatusJson({ traffic: 'live', apiUrl: discovery.apiUrl, saved, discovery });
      return;
    }
    log.info(`${discovery.displayName} is reachable.`);
    console.log(`API: ${formatUrl(discovery.apiUrl)}`);
    console.log(`Proxy: ${formatUrl(discovery.proxyUrl)}`);
    if (discovery.applicationRouting?.workersDev && !discovery.applicationRouting.zoneName) {
      console.log('Application domain: workers.dev (testing)');
      console.log('Add a domain: void platform domain set <domain>');
    } else {
      console.log(`Applications: *.${discovery.applicationDomain}`);
    }
    console.log(`Version: ${discovery.platformVersion}`);
    console.log(
      `Capabilities: ${Object.entries(discovery.capabilities)
        .filter(([, enabled]) => enabled)
        .map(([name]) => name)
        .join(', ')}`,
    );
    showPlatformFeatures(discovery);
    return;
  }

  const { runPlatformLifecycleCommand } = await import('./platform-lifecycle.ts');
  await runPlatformLifecycleCommand(args);
}

/** Checks the installation's state in Cloudflare for settings an upgrade could not fix on its own. */
async function checkSavedInstallation(manifest: PlatformInstallationManifest): Promise<void> {
  const [auth, cloudflare, provisioning, registry] = await Promise.all([
    import('./platform-auth.ts'),
    import('./platform-cloudflare.ts'),
    import('./platform-install-provisioning.ts'),
    import('./platform-registry.ts'),
  ]);
  const routingKv = manifest.resources.find((resource) => resource.key === 'routing-kv')?.id;
  if (!routingKv) {
    throw new Error(
      `platform: The installation has no routing namespace recorded. Run \`void platform repair ${manifest.id}\` first.`,
    );
  }
  const credential = await auth.resolvePlatformCloudflareCredential({
    savedManagementToken: registry.readInstallationRecoverySecrets(manifest)?.managementApiToken,
  });
  const client = new cloudflare.PlatformCloudflareClient(credential.token, {
    credential: auth.platformOperatorCredentialLabel(credential),
  });
  const logins = provisioning.signupAllowlistUsernames(
    await provisioning.readSignupAllowlist(client, manifest.account.id, routingKv),
  );
  if (logins.length > 0) {
    log.warn(provisioning.signupAllowlistUsernameWarning(logins));
  } else {
    log.info('Signup allowlist: every GitHub grant names an account, not a username.');
  }
}

function showPlatformFeatures(discovery: PlatformDiscoveryDocument): void {
  const features = platformFeatureStates(discovery);
  const width = Math.max(...features.map(({ title }) => title.length)) + 3;
  for (const [index, { title, enabled }] of features.entries()) {
    const state = enabled === null ? 'unknown' : enabled ? 'on' : 'off';
    console.log(`${(index === 0 ? 'Features' : '').padEnd(11)}${title.padEnd(width)}${state}`);
  }
}

/** Prints `void platform status --json`. Only a live platform reports what `discovery` holds. */
function printPlatformStatusJson({
  traffic,
  apiUrl,
  saved,
  discovery,
}: {
  traffic: 'live' | 'disabled' | 'unknown';
  apiUrl: string | null;
  saved: PlatformInstallationManifest | undefined;
  discovery?: PlatformDiscoveryDocument;
}): void {
  console.log(
    JSON.stringify(
      {
        traffic,
        apiUrl,
        displayName: discovery?.displayName ?? null,
        installationId: discovery?.installationId ?? saved?.id ?? null,
        proxyUrl: discovery?.proxyUrl ?? null,
        applicationDomain: discovery?.applicationDomain ?? null,
        version: discovery?.platformVersion ?? null,
        features: discovery
          ? Object.fromEntries(
              platformFeatureStates(discovery).map(({ name, enabled }) => [name, enabled]),
            )
          : null,
        savedInstallation: saved
          ? {
              id: saved.id,
              status: saved.status,
              updatedAt: saved.updatedAt,
              operation: saved.operation
                ? {
                    action: saved.operation.action,
                    phase: saved.operation.phase,
                    fromVersion: saved.operation.fromVersion,
                    toVersion: saved.operation.toVersion,
                  }
                : null,
            }
          : null,
      },
      null,
      2,
    ),
  );
}

function showSavedInstallationStatus(manifest: PlatformInstallationManifest): void {
  console.log(`Saved installation: ${manifest.id} (${manifest.status})`);
  console.log(`Checkpoint: ${manifest.updatedAt}`);
  if (manifest.deployment.runtimeLogs) {
    console.log(`Runtime logs: ${manifest.deployment.runtimeLogs}`);
  }
  if (manifest.operation) {
    const operation = manifest.operation;
    console.log(`Saved operation: ${operation.action} — ${operation.phase}`);
    console.log(`Runtime: ${operation.fromVersion ?? 'new installation'} → ${operation.toVersion}`);
  }
  if (manifest.endpoints.apiUrl) {
    console.log(`Administrator status: ${formatUrl(`${manifest.endpoints.apiUrl}/admin/status`)}`);
  }
}
