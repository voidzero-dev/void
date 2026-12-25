import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it, expect, afterEach } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import { GENERATED_ASSET_HEADERS_MARKER } from '../../src/asset-worker-bypass.ts';
import { parseHeadersFile, readGeneratedAssetHeadersFile } from '../../src/cli/headers.ts';

const tmpDir = await packageFixturePath(import.meta.dirname, '.tmp-headers-file-test');

async function setup(content?: string) {
  await rm(tmpDir, { recursive: true, force: true });
  await mkdir(tmpDir, { recursive: true });
  if (content !== undefined) {
    await writeFile(join(tmpDir, '_headers'), content);
  }
}

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

describe('parseHeadersFile', () => {
  it('returns undefined for missing file', async () => {
    await setup(); // no _headers written
    expect(parseHeadersFile(tmpDir)).toBeUndefined();
  });

  it('returns undefined for empty file', async () => {
    await setup('');
    expect(parseHeadersFile(tmpDir)).toBeUndefined();
  });

  it('returns undefined for file with only comments and blanks', async () => {
    await setup('# This is a comment\n\n# Another comment\n');
    expect(parseHeadersFile(tmpDir)).toBeUndefined();
  });

  it('parses SvelteKit format (comments, ! directives, mixed indentation)', async () => {
    await setup(
      [
        '# SvelteKit generated headers',
        '/_app/*',
        '  Cache-Control: no-cache',
        '  X-Robots-Tag: noindex',
        '',
        '/_app/immutable/*',
        '\tCache-Control: public, immutable, max-age=31536000',
      ].join('\n'),
    );
    const result = parseHeadersFile(tmpDir);
    expect(result).toEqual([
      {
        pattern: '/_app/*',
        headers: [
          ['Cache-Control', 'no-cache'],
          ['X-Robots-Tag', 'noindex'],
        ],
      },
      {
        pattern: '/_app/immutable/*',
        headers: [['Cache-Control', 'public, immutable, max-age=31536000']],
      },
    ]);
  });

  it('parses Nuxt format and sorts by pattern length (most-specific last)', async () => {
    // Nuxt _headers lists most-specific first — parser should reorder
    await setup(
      [
        '/_nuxt/builds/meta/*',
        '  Cache-Control: public, max-age=31536000, immutable',
        '/_nuxt/builds/*',
        '  Cache-Control: public, max-age=1, must-revalidate',
        '/_nuxt/*',
        '  Cache-Control: public, max-age=31536000, immutable',
      ].join('\n'),
    );
    const result = parseHeadersFile(tmpDir);
    expect(result).toEqual([
      {
        pattern: '/_nuxt/*',
        headers: [['Cache-Control', 'public, max-age=31536000, immutable']],
      },
      {
        pattern: '/_nuxt/builds/*',
        headers: [['Cache-Control', 'public, max-age=1, must-revalidate']],
      },
      {
        pattern: '/_nuxt/builds/meta/*',
        headers: [['Cache-Control', 'public, max-age=31536000, immutable']],
      },
    ]);
  });

  it('skips ! unset directives', async () => {
    await setup(['/api/*', '  ! Cache-Control', '  X-Custom: value'].join('\n'));
    const result = parseHeadersFile(tmpDir);
    expect(result).toEqual([
      {
        pattern: '/api/*',
        headers: [['X-Custom', 'value']],
      },
    ]);
  });

  it('handles colons in header values', async () => {
    await setup(['/*', '  Link: <https://example.com>; rel="preconnect"'].join('\n'));
    const result = parseHeadersFile(tmpDir);
    expect(result).toEqual([
      {
        pattern: '/*',
        headers: [['Link', '<https://example.com>; rel="preconnect"']],
      },
    ]);
  });

  it('skips blocks with no valid headers', async () => {
    await setup(['/empty/*', '  ! Remove-This', '/valid/*', '  X-Custom: yes'].join('\n'));
    const result = parseHeadersFile(tmpDir);
    expect(result).toEqual([
      {
        pattern: '/valid/*',
        headers: [['X-Custom', 'yes']],
      },
    ]);
  });

  it('sorts by pattern length ascending (shortest first)', async () => {
    await setup(['/a/b/c/*', '  X: 1', '/*', '  X: 2', '/a/*', '  X: 3'].join('\n'));
    const result = parseHeadersFile(tmpDir);
    expect(result).toEqual([
      { pattern: '/*', headers: [['X', '2']] },
      { pattern: '/a/*', headers: [['X', '3']] },
      { pattern: '/a/b/c/*', headers: [['X', '1']] },
    ]);
  });

  it('skips lines without colons in header position', async () => {
    await setup(['/*', '  no-colon-here', '  Valid-Header: yes'].join('\n'));
    const result = parseHeadersFile(tmpDir);
    expect(result).toEqual([
      {
        pattern: '/*',
        headers: [['Valid-Header', 'yes']],
      },
    ]);
  });
});

describe('readGeneratedAssetHeadersFile', () => {
  it('returns the text of the _headers file Void generated', async () => {
    const content = `${GENERATED_ASSET_HEADERS_MARKER}\n/assets/app.js\n  Cache-Control: immutable\n`;
    await setup(content);
    expect(readGeneratedAssetHeadersFile(tmpDir)).toBe(content);
  });

  it('ignores a user-authored or missing file', async () => {
    await setup('/*\n  X-Test: yes\n');
    expect(readGeneratedAssetHeadersFile(tmpDir)).toBeUndefined();
    await setup();
    expect(readGeneratedAssetHeadersFile(tmpDir)).toBeUndefined();
  });
});

it('refuses a rule for one host, and names its line', async () => {
  await setup('/*\n  X-Test: yes\nhttps://app.example.workers.dev/*\n  X-Robots-Tag: noindex\n');
  expect(() => parseHeadersFile(tmpDir)).toThrow(
    '_headers line 3: "https://app.example.workers.dev/*" names a host',
  );
});
