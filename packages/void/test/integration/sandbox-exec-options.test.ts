import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { build } from 'vite';
import { expect, it } from 'vite-plus/test';

it('treats an explicit undefined exec option as omitted across Workers RPC', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'void-sandbox-exec-options-'));
  const root = join(import.meta.dirname, '../..');
  const entry = join(directory, 'entry.ts');
  const sdk = join(directory, 'sdk.ts');
  let runtime: Miniflare | undefined;
  try {
    await writeFile(sdk, 'export class Files {}');
    // The fake container reports the options it was given on stdout.
    await writeFile(
      entry,
      `
import { SandboxContainer } from ${JSON.stringify(join(root, 'src/runtime/sandbox/container.ts'))};
import { getSandbox } from ${JSON.stringify(join(root, 'src/runtime/sandbox/index.ts'))};
import { envContext } from ${JSON.stringify(join(root, 'src/runtime/env/raw.ts'))};
export class NativeBox extends SandboxContainer {
  get container() { return { running: false, async exec(argv, { signal, ...options }) {
    const report = JSON.stringify({ cwd: options.cwd ?? null, keys: Object.keys(options).sort() });
    return { pid: 1, stdin: null, stdout: new Response(report).body, stderr: null, exitCode: Promise.resolve(0) };
  } }; }
  async ensureRunning() {}
}
export default { fetch(request, env) { return envContext.run(env, async () => {
  const box = await getSandbox();
  const options = { omitted: {}, undefined: { cwd: undefined, env: undefined }, explicit: { cwd: '/tmp' } };
  const result = await box.run(['pwd'], options[new URL(request.url).pathname.slice(1)]);
  return new Response(result.stdout);
}); } };
`,
    );
    await build({
      configFile: false,
      logLevel: 'silent',
      plugins: [
        {
          name: 'sandbox-files-fixture',
          enforce: 'pre',
          resolveId: (id) => (id === '@cloudflare/sandbox' ? sdk : null),
        },
      ],
      ssr: { noExternal: true },
      build: {
        outDir: join(directory, 'dist'),
        ssr: entry,
        target: 'esnext',
        rollupOptions: {
          external: [/^cloudflare:/, /^node:/],
          output: { entryFileNames: 'entry.mjs', codeSplitting: false },
        },
      },
    });
    runtime = new Miniflare(
      convertV4MiniflareOptions({
        compatibilityDate: '2026-07-01',
        compatibilityFlags: ['nodejs_compat'],
        modules: true,
        modulesRoot: join(directory, 'dist'),
        scriptPath: join(directory, 'dist/entry.mjs'),
        durableObjects: { SANDBOX: { className: 'NativeBox', useSQLite: true } },
        resourcePersistencePath: join(directory, 'state'),
      }),
    );
    const report = async (path: string) =>
      (await runtime!.dispatchFetch(`http://sandbox/${path}`)).json();
    expect(await report('omitted')).toEqual({ cwd: '/workspace', keys: ['cwd'] });
    expect(await report('undefined')).toEqual({ cwd: '/workspace', keys: ['cwd'] });
    expect(await report('explicit')).toEqual({ cwd: '/tmp', keys: ['cwd'] });
  } finally {
    await runtime?.dispose();
    await rm(directory, { recursive: true, force: true });
  }
}, 30_000);
