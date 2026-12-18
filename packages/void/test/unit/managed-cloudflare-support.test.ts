import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vite-plus/test';
import {
  MANAGED_CLOUDFLARE_KEYS,
  managedCloudflareKeySupport,
} from '../../src/cli/managed-cloudflare-support.ts';
import type { ManagedCloudflareKeyStatus } from '../../src/cli/managed-cloudflare-support.ts';
import { FRIENDLY_BINDING_NAMES } from '../../src/cli/wrangler.ts';

const STATUS_LABELS: Record<ManagedCloudflareKeyStatus, string> = {
  supported: 'Supported',
  proxied: 'Proxied',
  'per-project': 'Per project',
  'native-only': 'Native only',
  refused: 'Refused',
};

const DOCS_PAGE = new URL(
  '../../../../docs/reference/cloudflare-platform-support.md',
  import.meta.url,
);
const START = '<!-- managed-cloudflare-support:start -->';
const END = '<!-- managed-cloudflare-support:end -->';

/** The keys table the docs page must contain, rendered from the support table. */
function renderSupportTable(): string {
  const rows = [...MANAGED_CLOUDFLARE_KEYS]
    .sort((a, b) => a.localeCompare(b))
    .map((key) => [key, managedCloudflareKeySupport(key)] as const)
    .map(([key, { status, note }]) => `| \`${key}\` | ${STATUS_LABELS[status]} | ${note ?? ''} |`);
  return ['| Key | On a Void platform | Notes |', '| --- | --- | --- |', ...rows].join('\n');
}

/** A Markdown table's cells, ignoring the padding the formatter adds. */
function tableCells(table: string): Array<Array<string>> {
  return table
    .trim()
    .split('\n')
    .filter((line) => !/^\|[\s:|-]+\|$/.test(line))
    .map((line) =>
      line
        .slice(1, -1)
        .split(' | ')
        .map((cell) => cell.trim()),
    );
}

/** Top-level keys of the Wrangler config schema this workspace installs. */
async function wranglerConfigKeys(): Promise<Array<string>> {
  const wranglerPackage = createRequire(import.meta.url).resolve('wrangler/package.json');
  const schema = JSON.parse(
    await readFile(join(dirname(wranglerPackage), 'config-schema.json'), 'utf8'),
  ) as { definitions: { RawConfig: { properties: Record<string, unknown> } } };
  return Object.keys(schema.definitions.RawConfig.properties);
}

describe('managed Cloudflare support table', () => {
  // A key missing from the table is refused, but a missing entry also means docs that
  // never mention it. Adding a Wrangler version with new keys must classify them.
  it('classifies every key in the Wrangler config schema', async () => {
    const missing = (await wranglerConfigKeys()).filter(
      (key) => !MANAGED_CLOUDFLARE_KEYS.includes(key),
    );
    expect(missing).toEqual([]);
  });

  it('classifies every binding field the native deploy checks', () => {
    const missing = Object.keys(FRIENDLY_BINDING_NAMES).filter(
      (key) => !MANAGED_CLOUDFLARE_KEYS.includes(key),
    );
    expect(missing).toEqual([]);
  });

  // The deploy refuses or skips a key before its platform entry could apply it.
  it('gives a platform entry only to keys a platform deploy keeps', () => {
    const unreachable = MANAGED_CLOUDFLARE_KEYS.filter((key) => {
      const { status, platform } = managedCloudflareKeySupport(key);
      return platform !== undefined && (status === 'refused' || status === 'native-only');
    });
    expect(unreachable).toEqual([]);
  });

  it('matches the docs page', async () => {
    const page = await readFile(DOCS_PAGE, 'utf8');
    const start = page.indexOf(START);
    const end = page.indexOf(END);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    // To update the page, paste renderSupportTable() between the markers and format it.
    expect(tableCells(page.slice(start + START.length, end))).toEqual(
      tableCells(renderSupportTable()),
    );
  });
});
