import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { deleteDispatchScript } from '../../src/cf-api.ts';
import { provisionSandboxController } from '../../src/provisioning/sandbox-controller.ts';

/** A provider request that never answers until its signal aborts. */
function hang(init?: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
  });
}

function shrinkTimeouts() {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const requested: Array<number> = [];
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    requested.push(ms);
    return timeout(10);
  });
  return requested;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('provider request timeouts', () => {
  it('stops deleting a dispatch script that never answers', async () => {
    const requested = shrinkTimeouts();
    vi.stubGlobal('fetch', (_input: RequestInfo | URL, init?: RequestInit) => hang(init));

    await expect(deleteDispatchScript('account', 'token', 'namespace', 'script')).rejects.toThrow();
    expect(requested).toEqual([30_000]);
  });

  it('stops uploading a sandbox controller that never answers', async () => {
    const requested = shrinkTimeouts();
    vi.stubGlobal('fetch', (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'PUT') {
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

    await expect(
      provisionSandboxController({
        accountId: 'account',
        apiToken: 'token',
        apiService: 'void-api',
        counters: {} as never,
        identity: { projectId: 'project', deploymentId: 'deployment', userId: 'user', slug: 'app' },
        sandbox: {
          bindingName: 'SANDBOX',
          className: 'Sandbox',
          containerName: 'void-sandbox',
          image: 'cloudflare/debian-trixie',
        },
      }),
    ).rejects.toThrow();
    expect(requested).toContain(60_000);
  });
});
