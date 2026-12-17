import { cloudflare } from '@cloudflare/vite-plugin';
import type { ConfigEnv, UserConfig } from 'vite';
import { afterEach, expect, it, vi } from 'vite-plus/test';
import {
  BUILD,
  createVoidProject,
  removeVoidProjects,
  SERVE,
} from '../helpers/plugin-cloudflare-config.ts';
import { getHookHandler } from '../helpers/vite-hooks.ts';

vi.mock('@cloudflare/vite-plugin', () => ({
  cloudflare: vi.fn(() => [
    { name: 'vite-plugin-cloudflare', config() {} },
    // Void wraps this hook to default Worker source maps on.
    { name: 'vite-plugin-cloudflare:config', config() {} },
  ]),
}));

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await removeVoidProjects();
});

const preview = { ...SERVE, isPreview: true };
const buildPreview = { env: preview, duringBuild: true };
const id = '0123456789abcdef0123456789abcdef';

const phases: Array<{
  phase: string;
  env: ConfigEnv;
  duringBuild?: boolean;
  remoteBindings?: boolean;
  native?: boolean;
  remote?: boolean;
  expected: boolean | undefined;
  warns?: boolean;
}> = [
  { phase: 'a build', env: BUILD, expected: false },
  { phase: 'a build preview', ...buildPreview, expected: false },
  {
    phase: 'a build preview with a remote binding',
    ...buildPreview,
    remote: true,
    expected: false,
    warns: true,
  },
  {
    phase: 'a build preview with a remote binding and an opt-out',
    ...buildPreview,
    remote: true,
    remoteBindings: false,
    expected: false,
  },
  { phase: 'a standalone preview', env: preview, expected: undefined },
  {
    phase: 'dev during a build',
    env: SERVE,
    duringBuild: true,
    expected: undefined,
  },
  {
    phase: 'a framework build preview with an opt-in',
    ...buildPreview,
    remoteBindings: true,
    expected: true,
  },
  {
    phase: 'a native build preview with an opt-in',
    ...buildPreview,
    remoteBindings: true,
    native: true,
    expected: true,
  },
  {
    phase: 'dev with remote bindings disabled',
    env: SERVE,
    remoteBindings: false,
    expected: false,
  },
];

it.each(phases)(
  'forwards the remote bindings setting for $phase',
  async ({ env, duringBuild, remoteBindings, native, remote, expected, warns }) => {
    const dependencies = native ? {} : { '@tanstack/react-start': '*' };
    const root = await createVoidProject(
      {},
      {
        'package.json': JSON.stringify({ type: 'module', dependencies }),
        // The build output that a preview reads. Void's inferred AI binding is remote only in dev.
        '.cloudflare/output/v1/config.json': JSON.stringify({
          buildContext: { isPreview: false, mode: 'production' },
        }),
        '.cloudflare/output/v1/workers/default/worker.config.json': JSON.stringify({
          name: 'app',
          compatibilityDate: '2026-02-24',
          env: remote ? { CONTENT: { type: 'kv', id, dev: { remote } } } : { AI: { type: 'ai' } },
        }),
        '.cloudflare/output/v1/workers/default/assets/index.html': '',
      },
    );
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const { voidPlugin } = await import('../../src/index.ts');
    const plugins = voidPlugin({ remoteBindings });
    const names = plugins.map((plugin) => plugin.name);
    // Vite runs `config` hooks in array order, and the Cloudflare plugin reads the setting in its own.
    expect(names.indexOf('void:cloudflare-config')).toBeLessThan(
      names.indexOf('vite-plugin-cloudflare'),
    );
    const bridge = plugins.find((plugin) => plugin.name === 'void:cloudflare-config');
    if (duringBuild) {
      await getHookHandler(bridge?.buildApp).call({} as never, {} as never);
    }
    const config = getHookHandler<(config: UserConfig, env: ConfigEnv) => void>(bridge?.config);
    config({}, env);
    const entry = plugins.find((plugin) => plugin.name === 'vite-plugin-cloudflare');
    await getHookHandler<(config: UserConfig, env: ConfigEnv) => unknown>(entry?.config)({}, env);

    const options = vi.mocked(cloudflare).mock.lastCall?.[0];
    expect(options).toBeDefined();
    expect(options?.remoteBindings).toBe(expected);
    const warnings = log.mock.calls.flat().filter((line) => String(line).includes('remote: true'));
    expect(warnings).toEqual(warns ? [expect.stringContaining('`remote: true`: CONTENT.')] : []);
  },
);
