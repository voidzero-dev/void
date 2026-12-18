import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { migrateBundler, migrateWranglerConfig } from '@cloudflare/autoconfig';
import { resolveAndParseConfig } from '@cloudflare/config';
import { describe, expect, it } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { translateWranglerConfig } from '../../src/cli/cf-config-migrate.ts';
import cases from '../fixtures/cf-config-cases.json' with { type: 'json' };

// Compare Void's evaluation of the converter's helper calls with the config Cloudflare writes.
async function reference(raw: Record<string, unknown>, mode = 'production') {
  const dir = await mkdtemp(await packageFixturePath(import.meta.dirname, 'cf-config-'));
  try {
    const configPath = join(dir, 'wrangler.json');
    await writeFile(configPath, JSON.stringify(raw));
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ dependencies: { cf: '1.0.0', '@cloudflare/vite-plugin': '^2.0.0' } }),
    );
    const settings = await migrateWranglerConfig(configPath, { force: true });
    const build = await migrateBundler(configPath, {
      bundler: 'vite',
      dryRun: true,
      installDependencies: false,
    });
    // Follow-ups are compared separately. Evaluate the config even if it requires intervention.
    const generated = await readFile(join(dir, 'cloudflare.config.ts'), 'utf8');
    const executablePath = join(dir, 'cloudflare.config.mjs');
    await writeFile(
      executablePath,
      generated
        .replace(/^throw new Error\("Migration incomplete\.[^\n]*\);\s*$/m, '')
        // `cf/config` only re-exports `@cloudflare/config/public`, which Void installs itself.
        .replaceAll(/(["'])cf\/config\1/g, "'@cloudflare/config/public'"),
    );
    const { default: input } = await import(pathToFileURL(executablePath).href);
    const parsed = await resolveAndParseConfig(input, { isPreview: false, mode });
    return {
      config: parsed.success ? parsed.data : null,
      followUps: [...settings.followUps, ...build.followUps],
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const worker = { name: 'app', compatibility_date: '2026-01-01' };
const rejected = [
  { ...worker, compatibility_flags: 'nodejs_compat' },
  { ...worker, limits: { cpu_ms: 'many' } },
  { ...worker, observability: { enabled: 'yes' } },
  { ...worker, d1_databases: [{ binding: 'DB', database_id: 5 }] },
];
const incomplete = [
  { name: 7 },
  { ...worker, compatibility_date: 'soon' },
  { ...worker, kv_namespaces: [{ binding: 'KV' }] },
];

// Each case is Wrangler-format settings and the environment to select. Together they contain
// every setting found in Void's own test suite and in the configs of Cloudflare's workers-sdk.
describe.concurrent("Void matches Cloudflare's generated config", () => {
  it.for(
    (cases as Array<{ raw: Record<string, unknown>; mode: string }>).map(
      (item, index) => [index, Object.keys(item.raw).join(', ').slice(0, 80), item] as const,
    ),
  )('case %i: %s', async ([, , { raw, mode }]) => {
    const input = structuredClone(raw);
    const expected = await reference(raw, mode);
    if (expected.config === null) {
      expect(() => translateWranglerConfig(raw, mode)).toThrow(
        'Void could not translate the built Cloudflare configuration.',
      );
    } else {
      const translated = translateWranglerConfig(raw, mode);
      expect(translated.config).toEqual(expected.config);
      expect(new Set(translated.followUps)).toEqual(new Set(expected.followUps));
    }
    expect(raw).toEqual(input);
  });
});

it.for(rejected)('rejects settings that cf rejects: %j', async (raw) => {
  expect((await reference(raw)).config).toBeNull();
  expect(() => translateWranglerConfig(raw, 'production')).toThrow(
    'Void could not translate the built Cloudflare configuration.',
  );
});

it.for(incomplete)('translates incomplete settings as cf does: %j', async (raw) => {
  expect(translateWranglerConfig(raw, 'production').config).toEqual((await reference(raw)).config);
});

it('ignores keys without a JSON value, as a settings file would', () => {
  const settings = { ...worker, vars: { KEPT: 'yes', UNSET: undefined, CALL: () => 1 } };
  expect(translateWranglerConfig(settings, 'production').config).toEqual({
    worker: {
      name: 'app',
      compatibilityDate: '2026-01-01',
      env: { KEPT: { type: 'text', value: 'yes' } },
    },
  });
});
