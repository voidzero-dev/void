import { createHash } from 'node:crypto';
import type { SpinnerResult } from '@voidzero-dev/vite-plus-prompts';
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test';
import { PlatformClient } from '../../src/cli/client.ts';
import { streamDirectR2Deploy } from '../../src/cli/deploy-managed-events.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';
import type { DeployManifest } from '../../src/cli/types.ts';
import { captureOutput } from '../helpers/cli-command.ts';
import { startFakePlatform, successScenario } from '../helpers/fake-platform.ts';
import type { FakePlatform, FakeWorkerModuleStore } from '../helpers/fake-platform.ts';
import { isolateVoidHome } from '../helpers/temp-void-home.ts';

vi.mock('../../src/cli/void-home.ts', () => import('../helpers/temp-void-home.ts'));
isolateVoidHome();

const manifest: DeployManifest = {
  version: 3,
  assetManifestVersion: 2,
  bindings: {},
  type: 'void',
  ssr: true,
  workerMain: 'index.js',
};

const entry = Buffer.from('export default { fetch() {} };\n');
const shared = Buffer.alloc(40_000, 0x61);
const route = Buffer.from('export const route = 1;\n');

/** Two modules share bytes, as bundlers emit for identical chunks. */
function workerFiles(): Map<string, Buffer> {
  return new Map([
    ['index.js', entry],
    ['chunks/a.js', shared],
    ['chunks/a-copy.js', shared],
    ['routes/home.js', route],
  ]);
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function md5(bytes: Buffer): string {
  return createHash('md5').update(bytes).digest('hex');
}

function modules(): Array<{ name: string; size: number; sha256: string }> {
  return Array.from(workerFiles(), ([name, bytes]) => ({
    name,
    size: bytes.length,
    sha256: sha256(bytes),
  }));
}

/** The status R2 answered for each Worker module key. */
function putStatuses(fake: FakePlatform): Record<string, number> {
  return Object.fromEntries(fake.workerPuts.map(({ key, status }) => [key, status]));
}

let platform: FakePlatform | undefined;
let output: ReturnType<typeof captureOutput>;

beforeEach(() => {
  output = captureOutput();
});

afterEach(async () => {
  output.restore();
  await platform?.close();
  platform = undefined;
});

async function deploy(
  workerModuleStore: FakeWorkerModuleStore | undefined,
  files: Map<string, Buffer> = workerFiles(),
  originalSources?: Buffer,
): Promise<{ fake: FakePlatform; messages: Array<string> }> {
  const fake = await startFakePlatform({
    scenario: { ...successScenario(), workerModuleStore },
    timeScale: 0.001,
  });
  platform = fake;
  const messages: Array<string> = [];
  const spinner = {
    start: () => {},
    stop: () => {},
    clear: () => {},
    error: () => {},
    message: (message: string) => messages.push(message),
  } as unknown as SpinnerResult;
  await streamDirectR2Deploy({
    client: new PlatformClient('fake-token', { apiUrl: fake.url }),
    project: { projectId: fake.projectId, slug: 'module-store' },
    manifest,
    assetManifest: {},
    assetPaths: new Map(),
    needed: [],
    preflightUsed: false,
    workerFiles: files,
    originalSources,
    spinner,
  });
  return { fake, messages };
}

it('uploads only the hashes the module store lacks, once per hash', async () => {
  const files = workerFiles();
  const { fake, messages } = await deploy({ stored: [sha256(entry)] }, files);

  expect(fake.workerUploadRequests).toEqual([
    {
      modules: Array.from(workerFiles(), ([name, bytes]) => ({
        name,
        size: bytes.length,
        sha256: sha256(bytes),
        md5: md5(bytes),
      })),
      store: true,
    },
  ]);
  expect(putStatuses(fake)).toEqual({ [sha256(shared)]: 200, [sha256(route)]: 200 });
  expect(fake.workerPuts).toHaveLength(2);
  for (const put of fake.workerPuts) {
    expect(put.headers['if-none-match']).toBe('*');
  }
  expect(messages).toContain('Uploading 2 of 4 worker modules to R2...');
  expect(fake.deployRequests).toHaveLength(1);
  // The finalized input names modules without their MD5.
  expect(fake.deployRequests[0]).toHaveProperty('workerInput', {
    id: 'wup_fake',
    modules: modules(),
    store: true,
  });
  // Buffers are released once the deploy is admitted.
  expect(files.size).toBe(0);
});

it('says when every module is already stored', async () => {
  const { fake, messages } = await deploy({
    stored: [sha256(entry), sha256(shared), sha256(route)],
  });

  expect(fake.workerPuts).toEqual([]);
  expect(messages).toContain('4 worker modules already stored');
  expect(fake.deployRequests).toHaveLength(1);
});

it('counts a 412 as a module that is already stored', async () => {
  const { fake } = await deploy({ storedAfterListing: [sha256(shared)] });

  expect(putStatuses(fake)).toEqual({
    [sha256(entry)]: 200,
    [sha256(shared)]: 412,
    [sha256(route)]: 200,
  });
  expect(fake.deployRequests).toHaveLength(1);
});

it('uploads modules admission found missing and resubmits the same input once', async () => {
  const files = workerFiles();
  const { fake } = await deploy({ lostBeforeAdmission: [sha256(shared)] }, files);

  expect(fake.workerUploadRequests).toHaveLength(2);
  expect(fake.workerUploadRequests[1]).toEqual({
    modules: [
      { name: 'chunks/a.js', size: shared.length, sha256: sha256(shared), md5: md5(shared) },
      { name: 'chunks/a-copy.js', size: shared.length, sha256: sha256(shared), md5: md5(shared) },
    ],
    store: true,
  });
  expect(fake.workerPuts.filter(({ key }) => key === sha256(shared))).toHaveLength(2);
  expect(fake.deployRequests).toHaveLength(2);
  expect(fake.deployRequests[1]).toEqual(fake.deployRequests[0]);
  expect(files.size).toBe(0);
});

it('fails when admission finds modules missing again after the upload', async () => {
  const files = workerFiles();
  const failure = deploy({ lostBeforeAdmission: [sha256(route)], lostTimes: 2 }, files);

  await expect(failure).rejects.toThrow(
    'deploy: Deploy failed (HTTP 409): 1 Worker modules are no longer stored. Upload them again.',
  );
  expect(platform?.workerUploadRequests).toHaveLength(2);
  expect(platform?.deployRequests).toHaveLength(2);
  expect(files.size).toBe(0);
});

const originalSources = Buffer.from('{"version":1,"maps":{}}');

it('stores the original sources beside the modules and names them in the Worker input', async () => {
  const { fake } = await deploy(
    { stored: [sha256(entry), sha256(shared), sha256(route)] },
    workerFiles(),
    originalSources,
  );

  expect(fake.workerUploadRequests[0]).toHaveProperty('originalSources', {
    size: originalSources.length,
    sha256: sha256(originalSources),
    md5: md5(originalSources),
  });
  expect(putStatuses(fake)).toEqual({ [sha256(originalSources)]: 200 });
  expect(fake.deployRequests[0]).toHaveProperty('workerInput', {
    id: 'wup_fake',
    modules: modules(),
    store: true,
    originalSources: { size: originalSources.length, sha256: sha256(originalSources) },
  });
});

it('uploads the original sources again when admission finds them missing', async () => {
  const { fake } = await deploy(
    { lostBeforeAdmission: [sha256(originalSources)] },
    workerFiles(),
    originalSources,
  );

  expect(fake.workerUploadRequests).toHaveLength(2);
  expect(fake.workerUploadRequests[1]).toEqual({
    modules: (fake.workerUploadRequests[0] as { modules: unknown }).modules,
    store: true,
    originalSources: {
      size: originalSources.length,
      sha256: sha256(originalSources),
      md5: md5(originalSources),
    },
  });
  expect(fake.workerPuts.filter(({ key }) => key === sha256(originalSources))).toHaveLength(2);
  // The modules were stored, so only the original sources went up again.
  expect(fake.workerPuts).toHaveLength(5);
  expect(fake.deployRequests).toHaveLength(2);
  expect(fake.deployRequests[1]).toEqual(fake.deployRequests[0]);
});

it('keeps the original sources in the module store when discovery fails', async () => {
  const { fake } = await deploy({ discoveryUnavailable: true }, workerFiles(), originalSources);

  expect(fake.requests).toContain('GET /.well-known/void-platform');
  expect(fake.workerUploadRequests).toEqual([
    {
      modules: expect.any(Array),
      store: true,
      originalSources: {
        size: originalSources.length,
        sha256: sha256(originalSources),
        md5: md5(originalSources),
      },
    },
  ]);
  expect(putStatuses(fake)).toHaveProperty(sha256(originalSources), 200);
  expect(fake.deployRequests[0]).toHaveProperty('workerInput', {
    id: 'wup_fake',
    modules: modules(),
    store: true,
    originalSources: { size: originalSources.length, sha256: sha256(originalSources) },
  });
});

it.each([
  ['without a module store', undefined],
  ['from before original sources', { withoutOriginalSources: true }],
])('fails before any upload on a platform %s', async (_, store) => {
  await expect(deploy(store, workerFiles(), originalSources)).rejects.toThrow(
    "This Void platform cannot keep the deployment's original sources, which Worker source maps no longer carry. Ask its administrator to upgrade with `void platform upgrade`.",
  );

  expect(platform?.workerUploadRequests).toEqual([]);
  expect(platform?.workerPuts).toEqual([]);
  expect(platform?.deployRequests).toEqual([]);
});

it('uses one upload URL per module when the platform has no module store', async () => {
  const files = workerFiles();
  const { fake, messages } = await deploy(undefined, files);

  expect(fake.workerUploadRequests).toEqual([{ modules: modules() }]);
  // One PUT per module, including the copy.
  expect(fake.requests.filter((request) => request.startsWith('PUT /__r2/worker/'))).toHaveLength(
    4,
  );
  expect(fake.workerPuts).toEqual([]);
  expect(messages).toContain('Uploading 4 worker modules to R2...');
  expect(fake.deployRequests).toEqual([
    expect.objectContaining({ workerInput: { id: 'wup_fake', modules: modules() } }),
  ]);
  expect(files.size).toBe(0);
});
