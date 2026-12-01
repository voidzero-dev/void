import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import {
  getWorkerAssetsDir,
  getWorkerBundleDir,
  getWorkerConfigPath,
  readBuildOutput,
} from '@cloudflare/build-output-utils';
import {
  cloudflareVersionMessageModule,
  cloudflareVersionMessageReference,
} from '@void/deploy-cloudflare';
import { expect, it } from 'vite-plus/test';
import { createCfVersionRunner } from '../../src/cli/cf-version-runner.ts';
import { Buffer } from '../../src/cli/node-buffer.ts';
import { listen, output } from '../helpers/cf-version-fixture.ts';

const message = 'void:' + JSON.stringify({ schema: 1, migrations: ['migration-例'.repeat(200)] });
const reference = cloudflareVersionMessageReference(message)!;
const name = cloudflareVersionMessageModule(reference);
const versionId = '33333333-3333-4333-8333-333333333333';
const workerName = 'void-test';

it('stages recovery modules only on version uploads, including an atomic retry', async () => {
  const prepared = await output({ assets: { directory: '../client' } });
  try {
    const original = readFileSync(getWorkerConfigPath(prepared.directory), 'utf8');
    const verified: Array<string> = [];
    const calls: Array<Array<string>> = [];
    const runner = createCfVersionRunner({
      output: prepared,
      workerName,
      verifyResources: async (directory) => {
        verified.push(directory);
        return { status: 0, stdout: '', stderr: '' };
      },
      runCf: async (args, { cwd }) => {
        calls.push(args);
        const built = await readBuildOutput(cwd);
        if (args.includes('--message=' + reference)) {
          expect(verified.at(-1)).toBe(cwd);
          expect(cwd).not.toBe(prepared.directory);
          expect(built.workers.default.config.manifest?.modules[name]).toEqual({ type: 'text' });
          expect(readFileSync(join(getWorkerBundleDir(cwd), name), 'utf8')).toBe(message);
          expect(existsSync(join(getWorkerAssetsDir(cwd), name))).toBe(false);
        } else {
          expect(cwd).toBe(prepared.directory);
          expect(built.workers.default.config.manifest?.modules).not.toHaveProperty(name);
        }
        return { status: 0, stdout: '', stderr: '', data: { versionId } };
      },
    });
    for (const type of ['versions.upload', 'worker.deploy'] as const) {
      const uploaded = await runner({ type, workerName, message }, { capture: true });
      expect(uploaded.status, uploaded.stderr).toBe(0);
      expect(calls.at(-1)).toContain('--message=' + reference);
    }
    const traffic = await runner(
      {
        type: 'versions.deploy',
        workerName,
        message,
        versions: [{ versionId, percentage: 100 }],
      },
      { capture: true },
    );
    expect(traffic.status).toBe(0);
    const args = calls.at(-1)!;
    expect(JSON.parse(args[args.indexOf('--body') + 1]).annotations['workers/message']).toBe(
      reference,
    );
    expect(readFileSync(getWorkerConfigPath(prepared.directory), 'utf8')).toBe(original);
    expect(existsSync(join(getWorkerBundleDir(prepared.directory), name))).toBe(false);
  } finally {
    await prepared.dispose();
  }
});

it('includes the referenced text in pinned-secret uploads', async () => {
  const prepared = await output();
  const uploads: Array<Record<string, unknown>> = [];
  const apiBaseUrl = await listen(
    createServer(async (request, response) => {
      if (request.method === 'POST') {
        let json = '';
        for await (const chunk of request) {
          json += chunk;
        }
        uploads.push(JSON.parse(json));
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({ success: true, result: { id: versionId, bindings: [], urls: [] } }),
      );
    }),
  );
  try {
    prepared.activeSecrets = { versionId, bindings: [] };
    const runner = createCfVersionRunner({
      output: prepared,
      workerName,
      pinnedUpload: {
        accountId: 'account-id',
        apiBaseUrl,
        verifyUploader: () => true,
        getToken: async () => ({ ok: true, token: 'synthetic-token' }),
      },
      verifyResources: async () => ({ status: 0, stdout: '', stderr: '' }),
      runCf: () => {
        throw new Error('Unexpected cf command');
      },
    });
    for (const type of ['versions.upload', 'worker.deploy'] as const) {
      const uploaded = await runner({ type, workerName, message }, { capture: true });
      expect(uploaded.status, uploaded.stderr).toBe(0);
      expect(uploads.at(-1)).toMatchObject({
        annotations: { 'workers/message': reference },
        modules: expect.arrayContaining([
          {
            name,
            content_type: 'text/plain',
            content_base64: Buffer.from(message).toString('base64'),
          },
        ]),
      });
    }
  } finally {
    await prepared.dispose();
  }
});

it.each(
  process.platform === 'win32' ? ['declared', 'unlisted'] : ['declared', 'unlisted', 'symlink'],
)('preserves a %s module with a conflicting recovery name', async (kind) => {
  const prepared = await output();
  try {
    const path = join(getWorkerBundleDir(prepared.directory), name);
    const configPath = getWorkerConfigPath(prepared.directory);
    if (kind === 'symlink') {
      symlinkSync(configPath, path);
    } else {
      writeFileSync(path, 'application text');
      if (kind === 'declared') {
        const config = JSON.parse(readFileSync(configPath, 'utf8'));
        config.manifest.modules[name] = { type: 'text' };
        writeFileSync(configPath, JSON.stringify(config));
      }
    }
    const original = readFileSync(path, 'utf8');
    const runner = createCfVersionRunner({
      output: prepared,
      workerName,
      verifyResources: async () => ({ status: 0, stdout: '', stderr: '' }),
      runCf: () => {
        throw new Error('Unexpected cf command');
      },
    });
    const failed = await runner(
      { type: 'versions.upload', workerName, message },
      { capture: true },
    );
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain(name);
    expect(readFileSync(path, 'utf8')).toBe(original);
  } finally {
    await prepared.dispose();
  }
});
