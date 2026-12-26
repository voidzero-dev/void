import { CloudflareApiTimeoutError } from '@void/deploy-cloudflare/api';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { deleteDispatchScript } from '../../src/cf-api.ts';
import { platformCloudflareApi } from '../../src/cloudflare-client.ts';
import { provisionSandboxController } from '../../src/provisioning/sandbox-controller.ts';

/** A provider request that never answers until its signal aborts. */
function hang(init?: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('provider request timeouts', () => {
  it('stops deleting a dispatch script that never answers', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', (_input: RequestInfo | URL, init?: RequestInit) => hang(init));

    const deleted = deleteDispatchScript(
      platformCloudflareApi('token'),
      'account',
      'namespace',
      'script',
    ).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await deleted).toBeInstanceOf(CloudflareApiTimeoutError);
  });

  it('stops uploading a sandbox controller that never answers', async () => {
    vi.useFakeTimers();
    let uploadStarted!: () => void;
    const uploading = new Promise<void>((resolve) => {
      uploadStarted = resolve;
    });
    vi.stubGlobal('fetch', (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') {
        uploadStarted();
        return hang(init);
      }
      // No controller exists yet.
      return Promise.resolve(
        Response.json(
          { success: false, errors: [{ code: 10_007, message: 'not found' }] },
          { status: 404 },
        ),
      );
    });

    const provisioned = provisionSandboxController({
      accountId: 'account',
      apiToken: 'token',
      apiService: 'void-api',
      counters: {} as never,
      tailConsumers: [{ service: 'void-tail' }],
      logDeploymentId: 'deployment',
      identity: { projectId: 'project', deploymentId: 'deployment', userId: 'user', slug: 'app' },
      sandbox: {
        bindingName: 'SANDBOX',
        className: 'Sandbox',
        containerName: 'void-sandbox',
        image: 'cloudflare/debian-trixie',
      },
    }).catch((error: unknown) => error);
    await uploading;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await provisioned).toBeInstanceOf(CloudflareApiTimeoutError);
  });
});
