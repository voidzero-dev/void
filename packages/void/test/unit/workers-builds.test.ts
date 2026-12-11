import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import {
  canPromptInTerminal,
  confirmWorkersBuildsWorker,
  readWorkersBuildsContext,
  readWorkersBuildsPlaceholderVersion,
  reconfirmWorkersBuildsPlaceholder,
  resolveDeployOutputFile,
  withRecordedWorkersBuildsEnv,
  workersBuildsAccountMismatch,
  workersBuildsTargetMismatch,
  workersBuildsVersionSource,
  writeDeployOutputEntry,
} from '../../src/cli/workers-builds.ts';

const SHA = '0123456789abcdef0123456789abcdef01234567';

const BUILDS_ENV = {
  WORKERS_CI: '1',
  WORKERS_CI_BUILD_UUID: 'build-1',
  WORKERS_CI_BRANCH: 'main',
  WORKERS_CI_COMMIT_SHA: SHA,
  WRANGLER_CI_OVERRIDE_NAME: 'my-app',
  WRANGLER_CI_MATCH_TAG: 'tag-1',
  CLOUDFLARE_ACCOUNT_ID: 'account-1',
};

let dir: string | undefined;
afterEach(() => {
  vi.unstubAllEnvs();
  if (dir) {
    rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

function withTerminal<T>(interactive: boolean, run: () => T): T {
  const descriptors = [process.stdin, process.stdout].map((stream) => {
    const descriptor = Object.getOwnPropertyDescriptor(stream, 'isTTY');
    Object.defineProperty(stream, 'isTTY', { configurable: true, value: interactive });
    return { stream, descriptor };
  });
  try {
    return run();
  } finally {
    for (const { stream, descriptor } of descriptors) {
      if (descriptor) {
        Object.defineProperty(stream, 'isTTY', descriptor);
      } else {
        Reflect.deleteProperty(stream, 'isTTY');
      }
    }
  }
}

describe('Workers Builds detection', () => {
  it('reads the Builds context only when WORKERS_CI is set', () => {
    expect(readWorkersBuildsContext({})).toBeNull();
    expect(readWorkersBuildsContext({ WORKERS_CI: '0', WORKERS_CI_BRANCH: 'main' })).toBeNull();
    expect(readWorkersBuildsContext(BUILDS_ENV)).toEqual({
      buildId: 'build-1',
      branch: 'main',
      commit: SHA,
      workerName: 'my-app',
      matchTag: 'tag-1',
      accountId: 'account-1',
    });
  });

  it('reads the cf CLI Worker name and tag when the Wrangler ones are unset', () => {
    const { WRANGLER_CI_OVERRIDE_NAME: _name, WRANGLER_CI_MATCH_TAG: _tag, ...env } = BUILDS_ENV;
    expect(
      readWorkersBuildsContext({
        ...env,
        CLOUDFLARE_CI_OVERRIDE_WORKER_NAME: 'cf-app',
        CLOUDFLARE_CI_MATCH_WORKER_TAG: 'cf-tag',
      }),
    ).toMatchObject({ workerName: 'cf-app', matchTag: 'cf-tag' });
  });

  it('drops a commit value that is not a full SHA, as deploy-hook builds report the branch', () => {
    expect(
      readWorkersBuildsContext({ ...BUILDS_ENV, WORKERS_CI_COMMIT_SHA: 'main' })?.commit,
    ).toBeNull();
  });

  it('never prompts in Workers Builds, even on a terminal', () => {
    withTerminal(true, () => {
      expect(canPromptInTerminal({})).toBe(true);
      expect(canPromptInTerminal(BUILDS_ENV)).toBe(false);
    });
    withTerminal(false, () => {
      expect(canPromptInTerminal({})).toBe(false);
    });
  });

  it('records the Builds context and output file once, before project code can change them', () => {
    const recorded = withRecordedWorkersBuildsEnv(
      {},
      { ...BUILDS_ENV, WRANGLER_OUTPUT_FILE_PATH: '/tmp/builds/output.json' },
    );
    expect(recorded.workersBuilds?.workerName).toBe('my-app');
    expect(recorded.deployOutputFile).toMatch(/output\.json$/);
    expect(withRecordedWorkersBuildsEnv(recorded, {})).toEqual(recorded);
    expect(withRecordedWorkersBuildsEnv({}, {})).toEqual({
      workersBuilds: null,
      deployOutputFile: null,
    });
  });
});

describe('Workers Builds target checks', () => {
  const builds = readWorkersBuildsContext(BUILDS_ENV);

  it('accepts the Worker Builds is connected to', () => {
    expect(
      workersBuildsTargetMismatch(builds, { workerName: 'my-app', workerNameSource: 'config' }),
    ).toBeNull();
    expect(
      workersBuildsTargetMismatch(null, { workerName: 'other', workerNameSource: 'config' }),
    ).toBeNull();
  });

  it('names both Workers and the fix when the project deploys another Worker', () => {
    const message = workersBuildsTargetMismatch(builds, {
      workerName: 'other-app',
      workerNameSource: 'package',
    });
    expect(message).toContain('Workers Builds is connected to the Worker "my-app"');
    expect(message).toContain('this project deploys "other-app" (from the package.json name)');
    expect(message).toContain('Set cloudflare.name to "my-app" in void.config.ts');
    expect(message).toContain(
      'connect this repository to the Worker "other-app" in Workers Builds with this app\'s folder as its root directory',
    );
    expect(message).toContain('Nothing was built or deployed.');
  });

  it('rejects a project account that differs from the Builds account', () => {
    expect(workersBuildsAccountMismatch(builds, undefined)).toBeNull();
    expect(workersBuildsAccountMismatch(builds, 'account-1')).toBeNull();
    expect(workersBuildsAccountMismatch(builds, 'account-2')).toContain(
      'Set cloudflare.account_id to "account-1" in void.config.ts',
    );
  });

  it('reports the commit and branch for the version message', () => {
    expect(workersBuildsVersionSource(builds)).toEqual({ commit: SHA, branch: 'main' });
    expect(workersBuildsVersionSource(null)).toBeUndefined();
    expect(workersBuildsVersionSource(readWorkersBuildsContext({ WORKERS_CI: '1' }))).toBe(
      undefined,
    );
  });
});

describe('Workers Builds Worker tag check', () => {
  const builds = readWorkersBuildsContext(BUILDS_ENV);

  function check(response: Response | Error, overrides: { token?: string } = {}) {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      if (response instanceof Error) {
        throw response;
      }
      return response.clone();
    });
    const result = confirmWorkersBuildsWorker({
      builds,
      workerName: 'my-app',
      accountId: 'account-1',
      apiBaseUrl: 'https://api.cloudflare.com/client/v4',
      token: 'token' in overrides ? overrides.token : 'builds-token',
      fetchImpl,
    });
    return { result, fetchImpl };
  }

  const service = (tag: unknown) =>
    Response.json({ success: true, result: { default_environment: { script: { tag } } } });

  it('returns the confirmed tag when the Worker matches the Builds tag', async () => {
    const { result, fetchImpl } = check(service('tag-1'));
    await expect(result).resolves.toEqual({ workerTag: 'tag-1', placeholderVersionId: null });
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.cloudflare.com/client/v4/accounts/account-1/workers/services/my-app',
      expect.objectContaining({ headers: { Authorization: 'Bearer builds-token' } }),
    );
  });

  it('skips untagged builds and stops a tagged build when its token is missing', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const base = {
      workerName: 'my-app',
      accountId: 'account-1',
      apiBaseUrl: 'https://api.cloudflare.com/client/v4',
      fetchImpl,
    };
    await expect(
      confirmWorkersBuildsWorker({ ...base, builds: null, token: 't' }),
    ).resolves.toEqual({ workerTag: null, placeholderVersionId: null });
    await expect(
      confirmWorkersBuildsWorker({
        ...base,
        builds: readWorkersBuildsContext({ WORKERS_CI: '1' }),
        token: 't',
      }),
    ).resolves.toEqual({ workerTag: null, placeholderVersionId: null });
    await expect(
      confirmWorkersBuildsWorker({ ...base, builds, token: undefined }),
    ).resolves.toMatchObject({ error: expect.stringContaining('Settings > Build > API token') });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('explains a preview build when the Worker has another tag', async () => {
    const { result } = check(service('preview-tag'));
    const outcome = await result;
    expect(outcome).toHaveProperty('error');
    const message = (outcome as { error: string }).error;
    expect(message).toContain('This happens in preview builds');
    expect(message).toContain(
      'Clear Enable Preview Builds under Settings > Build > Branch control',
    );
    expect(message).toContain('Nothing was built or deployed.');
  });

  it('explains a missing Worker', async () => {
    const { result } = check(Response.json({ success: false }, { status: 404 }));
    await expect(result).resolves.toEqual({
      error: expect.stringContaining(
        'Reconnect this repository to a Worker under Settings > Build',
      ),
    });
  });

  it('names the token permission when the token cannot read the Worker', async () => {
    for (const status of [401, 403]) {
      const { result } = check(Response.json({ success: false }, { status }));
      const outcome = await result;
      expect(outcome).toHaveProperty('error');
      const message = (outcome as { error: string }).error;
      expect(message).toContain(`cannot read the Worker "my-app" (HTTP ${status})`);
      expect(message).toContain('Workers Scripts: Edit');
      expect(message).not.toContain('Retry the build.');
    }
  });

  it('fails closed with a retry when the Worker cannot be read', async () => {
    for (const response of [
      Response.json({ success: false }, { status: 500 }),
      service(undefined),
      new Response('not json'),
      new Error('network down'),
    ]) {
      const { result } = check(response);
      await expect(result).resolves.toEqual({
        error: expect.stringContaining('Retry the build. Nothing was built or deployed.'),
      });
    }
  });
});

describe('Workers Builds placeholder Worker', () => {
  const API = 'https://api.cloudflare.com/client/v4';
  const ACCOUNT = `${API}/accounts/account-1/workers`;
  const STUB_VERSION = '176ee95f-0000-4000-8000-000000000000';

  type Fixture = {
    deployments: unknown;
    version: Record<string, unknown>;
    laterVersions?: Record<string, Record<string, unknown>>;
    domains: unknown;
    routes: unknown;
  };

  function placeholder(): Fixture {
    return {
      deployments: {
        deployments: [
          {
            created_on: '2026-11-26T12:00:00.000Z',
            versions: [{ version_id: STUB_VERSION, percentage: 100 }],
          },
        ],
      },
      version: {
        id: STUB_VERSION,
        annotations: { 'workers/triggered_by': 'upload' },
        resources: {
          bindings: [],
          script: {
            etag: 'template-etag',
            handlers: ['fetch'],
            named_handlers: [],
            last_deployed_from: 'dash_template',
          },
        },
      },
      domains: [],
      routes: [],
    };
  }

  function respond(fixture: Fixture) {
    return vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      const result =
        url === `${ACCOUNT}/scripts/my-app/deployments`
          ? fixture.deployments
          : url === `${ACCOUNT}/scripts/my-app/versions/${STUB_VERSION}`
            ? fixture.version
            : url.startsWith(`${ACCOUNT}/scripts/my-app/versions/`)
              ? fixture.laterVersions?.[url.slice(url.lastIndexOf('/') + 1)]
              : url === `${ACCOUNT}/domains?service=my-app`
                ? fixture.domains
                : url === `${ACCOUNT}/services/my-app/environments/production/routes`
                  ? fixture.routes
                  : undefined;
      return result === undefined
        ? Response.json({ success: false }, { status: 404 })
        : Response.json({ success: true, result });
    });
  }

  const read = (fetchImpl: typeof fetch) =>
    readWorkersBuildsPlaceholderVersion({
      workerName: 'my-app',
      accountId: 'account-1',
      apiBaseUrl: API,
      token: 'builds-token',
      fetchImpl,
    });

  it('returns the version of the dashboard hello-world Worker', async () => {
    await expect(read(respond(placeholder()))).resolves.toBe(STUB_VERSION);
  });

  const SECRET_VERSION = '00000000-0000-4000-8000-00000000000a';

  /** The placeholder after `void secret put`: the template script again, plus one secret. */
  function withSecret(): Fixture {
    const fixture = placeholder();
    fixture.deployments = {
      deployments: [
        {
          created_on: '2026-11-26T12:00:00.000Z',
          versions: [{ version_id: STUB_VERSION, percentage: 100 }],
        },
        {
          created_on: '2026-11-26T12:05:00.000Z',
          versions: [{ version_id: SECRET_VERSION, percentage: 100 }],
        },
      ],
    };
    fixture.laterVersions = {
      [SECRET_VERSION]: {
        id: SECRET_VERSION,
        annotations: { 'workers/triggered_by': 'secret' },
        resources: {
          bindings: [{ type: 'secret_text', name: 'API_KEY' }],
          script: { etag: 'template-etag', handlers: ['fetch'], last_deployed_from: 'api' },
        },
      },
    };
    return fixture;
  }

  it('adopts the placeholder after secrets were set on it', async () => {
    await expect(read(respond(withSecret()))).resolves.toBe(SECRET_VERSION);
  });

  it('adopts the placeholder after a rollback to its template version', async () => {
    const fixture = withSecret();
    fixture.deployments = {
      deployments: [
        {
          created_on: '2026-11-26T12:00:00.000Z',
          versions: [{ version_id: STUB_VERSION, percentage: 100 }],
        },
        {
          created_on: '2026-11-26T12:05:00.000Z',
          versions: [{ version_id: SECRET_VERSION, percentage: 100 }],
        },
        {
          created_on: '2026-11-26T12:10:00.000Z',
          versions: [{ version_id: STUB_VERSION, percentage: 100 }],
        },
      ],
    };
    await expect(read(respond(fixture))).resolves.toBe(STUB_VERSION);
  });

  it('rejects a later version that is more than the template plus secrets', async () => {
    const variants: Array<(fixture: Fixture) => void> = [
      (fixture) => {
        const later = fixture.laterVersions?.[SECRET_VERSION];
        if (later) {
          later.resources = {
            bindings: [{ type: 'secret_text', name: 'API_KEY' }],
            script: { etag: 'edited-etag', handlers: ['fetch'] },
          };
        }
      },
      (fixture) => {
        const later = fixture.laterVersions?.[SECRET_VERSION];
        if (later) {
          later.resources = {
            bindings: [{ type: 'plain_text', name: 'MODE' }],
            script: { etag: 'template-etag', handlers: ['fetch'] },
          };
        }
      },
      (fixture) => {
        fixture.version.resources = {
          bindings: [],
          script: { handlers: ['fetch'], last_deployed_from: 'dash_template' },
        };
      },
      (fixture) => {
        const later = fixture.laterVersions?.[SECRET_VERSION];
        if (later) {
          later.annotations = { 'workers/message': 'Edited in the dashboard' };
        }
      },
      (fixture) => {
        const ids = Array.from({ length: 11 }, (_, index) =>
          index === 0
            ? STUB_VERSION
            : `${SECRET_VERSION.slice(0, -2)}${String(index).padStart(2, '0')}`,
        );
        const secretVersion = fixture.laterVersions?.[SECRET_VERSION];
        fixture.deployments = {
          deployments: ids.map((id, index) => ({
            created_on: `2026-11-26T12:${String(index).padStart(2, '0')}:00.000Z`,
            versions: [{ version_id: id, percentage: 100 }],
          })),
        };
        fixture.laterVersions = Object.fromEntries(
          ids.slice(1).map((id) => [id, { ...secretVersion, id }]),
        );
      },
    ];
    for (const change of variants) {
      const fixture = withSecret();
      change(fixture);
      await expect(read(respond(fixture))).resolves.toBeNull();
    }
  });

  it('rejects any Worker that may serve something to keep', async () => {
    const variants: Array<(fixture: Fixture) => void> = [
      (fixture) => {
        fixture.version.resources = {
          bindings: [{ type: 'kv_namespace', name: 'KV' }],
          script: { handlers: ['fetch'], last_deployed_from: 'dash_template' },
        };
      },
      (fixture) => {
        fixture.version.resources = {
          bindings: [],
          script: { handlers: ['fetch'], last_deployed_from: 'dash' },
        };
      },
      (fixture) => {
        fixture.version.resources = {
          bindings: [],
          script: { handlers: ['fetch', 'scheduled'], last_deployed_from: 'dash_template' },
        };
      },
      (fixture) => {
        fixture.version.resources = {
          bindings: [],
          script: { last_deployed_from: 'dash_template' },
        };
      },
      (fixture) => {
        fixture.version.resources = {
          bindings: [],
          script: {
            handlers: ['fetch'],
            named_handlers: [{ name: 'Counter', handlers: ['fetch'] }],
            last_deployed_from: 'dash_template',
          },
        };
      },
      (fixture) => {
        fixture.version.annotations = { 'workers/message': 'Edited in the dashboard' };
      },
      (fixture) => {
        fixture.version.id = 'another-version';
      },
      (fixture) => {
        fixture.deployments = {
          deployments: [
            {
              created_on: '2026-11-26T12:00:00.000Z',
              versions: [
                { version_id: STUB_VERSION, percentage: 50 },
                { version_id: 'another-version', percentage: 50 },
              ],
            },
          ],
        };
      },
      (fixture) => {
        fixture.domains = [{ hostname: 'app.example.com', service: 'my-app' }];
      },
      (fixture) => {
        fixture.routes = [{ pattern: 'example.com/*' }];
      },
      (fixture) => {
        fixture.routes = undefined;
      },
    ];
    for (const change of variants) {
      const fixture = placeholder();
      change(fixture);
      await expect(read(respond(fixture))).resolves.toBeNull();
    }
  });

  it('reconfirms the placeholder right before activation', async () => {
    const reconfirm = (placeholderVersionId: string | null, fetchImpl: typeof fetch) =>
      reconfirmWorkersBuildsPlaceholder({
        placeholderVersionId,
        workerName: 'my-app',
        accountId: 'account-1',
        apiBaseUrl: API,
        token: 'builds-token',
        fetchImpl,
      });
    const unchanged = respond(placeholder());
    await expect(reconfirm(STUB_VERSION, unchanged)).resolves.toBeNull();
    const notAdopting = respond(placeholder());
    await expect(reconfirm(null, notAdopting)).resolves.toBeNull();
    expect(notAdopting).not.toHaveBeenCalled();
    const changed = placeholder();
    changed.domains = [{ hostname: 'app.example.com', service: 'my-app' }];
    await expect(reconfirm(STUB_VERSION, respond(changed))).resolves.toContain(
      'the Worker "my-app" changed during the build',
    );
  });

  it('reads the newest deployment', async () => {
    const fixture = placeholder();
    fixture.deployments = {
      deployments: [
        {
          created_on: '2026-11-26T13:00:00.000Z',
          versions: [{ version_id: 'void-version', percentage: 100 }],
        },
        {
          created_on: '2026-11-26T12:00:00.000Z',
          versions: [{ version_id: STUB_VERSION, percentage: 100 }],
        },
      ],
    };
    await expect(read(respond(fixture))).resolves.toBeNull();
  });

  it('rejects a rollback to the template version after another deployment', async () => {
    const fixture = placeholder();
    fixture.deployments = {
      deployments: [
        {
          created_on: '2026-11-26T14:00:00.000Z',
          versions: [{ version_id: STUB_VERSION, percentage: 100 }],
        },
        {
          created_on: '2026-11-26T13:00:00.000Z',
          versions: [{ version_id: 'void-version', percentage: 100 }],
        },
        {
          created_on: '2026-11-26T12:00:00.000Z',
          versions: [{ version_id: STUB_VERSION, percentage: 100 }],
        },
      ],
    };
    await expect(read(respond(fixture))).resolves.toBeNull();
  });

  it('accepts the placeholder deployed more than once', async () => {
    const fixture = placeholder();
    fixture.deployments = {
      deployments: [
        {
          created_on: '2026-11-26T13:00:00.000Z',
          versions: [{ version_id: STUB_VERSION, percentage: 100 }],
        },
        {
          created_on: '2026-11-26T12:00:00.000Z',
          versions: [{ version_id: STUB_VERSION, percentage: 100 }],
        },
      ],
    };
    await expect(read(respond(fixture))).resolves.toBe(STUB_VERSION);
  });

  it('treats a rejected read as no placeholder', async () => {
    await expect(
      read(vi.fn<typeof fetch>(async () => Response.json({ success: false }, { status: 403 }))),
    ).resolves.toBeNull();
  });

  it('asks for a retry when the placeholder check cannot finish', async () => {
    const transient = (status: number) => {
      const healthy = respond(placeholder());
      return vi.fn<typeof fetch>(async (input, init) =>
        String(input) === `${ACCOUNT}/domains?service=my-app`
          ? Response.json({ success: false }, { status })
          : healthy(input, init),
      );
    };
    const offline = vi.fn<typeof fetch>(async () => {
      throw new Error('network down');
    });
    await expect(read(offline)).rejects.toThrow('network down');
    await expect(read(transient(503))).rejects.toThrow('HTTP 503');
    await expect(read(transient(429))).rejects.toThrow('HTTP 429');

    const services = (fallback: typeof fetch) =>
      vi.fn<typeof fetch>(async (input, init) =>
        String(input) === `${ACCOUNT}/services/my-app`
          ? Response.json({
              success: true,
              result: { default_environment: { script: { tag: 'tag-1' } } },
            })
          : fallback(input, init),
      );
    const confirmed = await confirmWorkersBuildsWorker({
      builds: readWorkersBuildsContext(BUILDS_ENV),
      workerName: 'my-app',
      accountId: 'account-1',
      apiBaseUrl: API,
      token: 'builds-token',
      fetchImpl: services(transient(502)),
    });
    expect(confirmed).toEqual({
      error: expect.stringContaining('could not check whether it is still the placeholder Worker'),
    });
    expect(confirmed).toEqual({ error: expect.stringContaining('Retry the build.') });

    await expect(
      reconfirmWorkersBuildsPlaceholder({
        placeholderVersionId: STUB_VERSION,
        workerName: 'my-app',
        accountId: 'account-1',
        apiBaseUrl: API,
        token: 'builds-token',
        fetchImpl: offline,
      }),
    ).resolves.toContain('could not check that the Worker "my-app" is still the placeholder');
  });

  it('reports the placeholder with the confirmed Worker tag', async () => {
    const fixture = placeholder();
    const placeholderFetch = respond(fixture);
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) =>
      String(input) === `${ACCOUNT}/services/my-app`
        ? Response.json({
            success: true,
            result: { default_environment: { script: { tag: 'tag-1' } } },
          })
        : placeholderFetch(input, init),
    );
    await expect(
      confirmWorkersBuildsWorker({
        builds: readWorkersBuildsContext(BUILDS_ENV),
        workerName: 'my-app',
        accountId: 'account-1',
        apiBaseUrl: API,
        token: 'builds-token',
        fetchImpl,
      }),
    ).resolves.toEqual({ workerTag: 'tag-1', placeholderVersionId: STUB_VERSION });
  });
});

describe('Wrangler-compatible deploy output', () => {
  it('resolves WRANGLER_OUTPUT_FILE_PATH before WRANGLER_OUTPUT_FILE_DIRECTORY', () => {
    expect(resolveDeployOutputFile({})).toBeNull();
    expect(
      resolveDeployOutputFile({
        WRANGLER_OUTPUT_FILE_PATH: '/tmp/a/output.json',
        WRANGLER_OUTPUT_FILE_DIRECTORY: '/tmp/b',
      }),
    ).toMatch(/\/tmp\/a\/output\.json$/);
    expect(resolveDeployOutputFile({ WRANGLER_OUTPUT_FILE_DIRECTORY: '/tmp/b' })).toMatch(
      /\/tmp\/b\/wrangler-output-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_\d{3}-[0-9a-f]{6}\.json$/,
    );
  });

  it('appends one ND-JSON deploy entry and keeps earlier entries', () => {
    dir = mkdtempSync(join(tmpdir(), 'void-builds-output-'));
    const file = join(dir, 'nested', 'output.json');
    writeDeployOutputEntry(
      file,
      { workerName: 'my-app', versionId: 'version-1', url: 'https://my-app.example.workers.dev' },
      () => {},
    );
    writeDeployOutputEntry(
      file,
      { workerName: 'my-app', versionId: 'version-2', url: undefined, workerTag: 'tag-1' },
      () => {},
    );
    const entries = readFileSync(file, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual({
      type: 'deploy',
      version: 1,
      worker_name: 'my-app',
      worker_tag: null,
      version_id: 'version-1',
      targets: ['https://my-app.example.workers.dev'],
      worker_name_overridden: false,
      timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });
    expect(entries[1]).toMatchObject({ version_id: 'version-2', worker_tag: 'tag-1', targets: [] });
  });

  it('warns instead of failing when the output file cannot be written', () => {
    dir = mkdtempSync(join(tmpdir(), 'void-builds-output-'));
    const blocker = join(dir, 'file');
    writeFileSync(blocker, '');
    const warnings: Array<string> = [];
    writeDeployOutputEntry(
      join(blocker, 'output.json'),
      { workerName: 'my-app', versionId: 'version-1', url: undefined },
      (message) => warnings.push(message),
    );
    expect(warnings).toEqual([
      expect.stringContaining('the deployment succeeded, but its result could not be written'),
    ]);
  });

  it('writes nothing without an output file', () => {
    const warn = vi.fn();
    writeDeployOutputEntry(null, { workerName: 'my-app', versionId: 'v', url: undefined }, warn);
    expect(warn).not.toHaveBeenCalled();
  });
});
