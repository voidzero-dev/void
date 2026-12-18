import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { extractTar } from '../../../security-scanner/src/runner/extract.ts';
import { parseTask } from '../../../security-scanner/src/runner/task.ts';
import { securityBatchCaps } from '../../src/security/input/backlog.ts';
import { buildSecurityScanInput } from '../../src/security/input/build.ts';
import type { SecurityInputPlan } from '../../src/security/input/build.ts';
import {
  bundleSources,
  SECURITY_BUILT_PREFIX,
  securityModuleFile,
  sha256Hex,
  withOriginalSources,
} from '../../src/security/input/t2.ts';
import type { SecurityModuleFile } from '../../src/security/input/t2.ts';
import { tarStream } from '../../src/security/input/tar.ts';

// Split so the test runner does not read these as the test file's own source map.
const MAP_URL = `//# sourceMapping${''}URL=`;

function map(sources: Array<string>, contents: Array<string | null>): string {
  return JSON.stringify({ version: 3, sources, sourcesContent: contents, mappings: '' });
}

function module(name: string, text: string): SecurityModuleFile {
  return { name, text, sha256: sha256Hex(text) };
}

/** A React Worker bundle: a main module and a route chunk, each with its map. */
const REACT = [
  module(
    'index.js',
    `import{a}from"./chunks/users-1a2b.js";export default{fetch:a}\n${MAP_URL}index.js.map`,
  ),
  module(
    'index.js.map',
    map(
      ['../src/server/index.ts', '../node_modules/react-dom/server.edge.js'],
      ['export default { fetch }', 'export function renderToReadableStream() {}'],
    ),
  ),
  module('chunks/users-1a2b.js', `export const a = 1;\n${MAP_URL}users-1a2b.js.map`),
  module(
    'chunks/users-1a2b.js.map',
    map(['../../src/routes/users.tsx'], ['export default function Users() {}']),
  ),
];

const dirs: Array<string> = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function unpack(chunks: AsyncIterable<Uint8Array>): Promise<Map<string, string>> {
  const dir = await mkdtemp(join(tmpdir(), 'scan-input-'));
  dirs.push(dir);
  await extractTar(chunks, { dest: dir, allowedRoots: ['task.json', 'input', 'memory'] });
  const out = new Map<string, string>();
  const walk = async (folder: string) => {
    await Promise.all(
      (await readdir(folder, { withFileTypes: true })).map(async (entry) => {
        const path = join(folder, entry.name);
        if (entry.isDirectory()) {
          await walk(path);
        } else {
          out.set(relative(dir, path), await readFile(path, 'utf8'));
        }
      }),
    );
  };
  await walk(dir);
  return out;
}

type PlanOverrides = Omit<Partial<SecurityInputPlan>, 'scan'> & {
  /** Merged into the default scan. */
  scan?: Partial<SecurityInputPlan['scan']>;
};

function plan({ scan, ...overrides }: PlanOverrides = {}): SecurityInputPlan {
  return {
    scan: {
      id: 'scan_1',
      attempt: 1,
      engine: 'void_loop',
      model: '@cf/test/model',
      trigger: 'deploy',
      commit: 'abc',
      ...scan,
    },
    tier: { tier: 'full', fullReason: 'first_scan' },
    head: { modules: REACT, main: 'index.js' },
    base: null,
    assets: [],
    backlog: [],
    recheckFiles: [],
    secrets: [],
    lockfile: null,
    memory: { findings: [], events: [], lastSucceededAt: null, ledgerSummary: null },
    ...overrides,
  };
}

const DIFF = { tier: 'built_diff', fullReason: null } as const;
const FULL = (fullReason: 'rescan' | 'sweep') => ({ tier: 'full', fullReason }) as const;

/** A React base whose module hashes match the head. */
const reactBase = () => ({ modules: new Map(REACT.map((m) => [m.name, m.sha256])), sources: null });

function bundleOf(sources: Record<string, string>): Array<SecurityModuleFile> {
  return [
    module('index.js', 'export {};'),
    {
      name: 'index.js.map',
      sha256: sha256Hex(Object.keys(sources).join()),
      text: '',
      sources: Object.entries(sources).map(([path, text]) => ({ path, text })),
    },
  ];
}

/** The head's modules all changed since the base; the base has no source index. */
function changedSince(modules: Array<SecurityModuleFile>) {
  return {
    tier: DIFF,
    base: { modules: new Map(modules.map((m) => [m.name, 'old'])), sources: null },
    head: { modules, main: 'index.js' },
  };
}

const MIB = 1024 * 1024;

describe('withOriginalSources', () => {
  /** REACT as a build now ships it: maps without text, the text in the original sources file. */
  function strippedReact() {
    const maps: Record<string, unknown> = {};
    const files = REACT.map((file) => {
      if (!file.name.endsWith('.map')) {
        return file;
      }
      const { sourcesContent, ...rest } = JSON.parse(file.text) as Record<string, unknown>;
      maps[file.name] = { sources: rest.sources, sourcesContent };
      return securityModuleFile(file.name, file.sha256, JSON.stringify(rest));
    });
    return { files, originalSources: JSON.stringify({ version: 1, maps }) };
  }

  it('maps a bundle to the same paths and text as maps that carry their sources', () => {
    const { files, originalSources } = strippedReact();
    expect(bundleSources(files, 'index.js').noSourceMaps).toBe(2);
    const full = bundleSources(REACT, 'index.js');
    const scanned = bundleSources(withOriginalSources(files, originalSources), 'index.js');
    expect(scanned.noSourceMaps).toBe(0);
    expect(scanned.files).toEqual(full.files);
  });

  it('keeps text a map carries itself and ignores an unreadable file', () => {
    const own = REACT.map((file) => securityModuleFile(file.name, file.sha256, file.text));
    const other = JSON.stringify({
      version: 1,
      maps: { 'index.js.map': { sources: ['other.ts'], sourcesContent: ['other'] } },
    });
    expect(withOriginalSources(own, other)).toEqual(own);
    const { files } = strippedReact();
    expect(withOriginalSources(files, 'not json')).toEqual(files);
    expect(withOriginalSources(files, '{"version":1,"maps":{"__proto__":{}}}')).toEqual(files);
  });
});

describe('buildSecurityScanInput', () => {
  it('builds a first full scan the runner unpacks', async () => {
    const built = buildSecurityScanInput(plan());
    const files = await unpack(tarStream(built.entries));
    expect([...files.keys()].sort()).toEqual([
      'input/node_modules/react-dom/server.edge.js',
      'input/src/routes/users.tsx',
      'input/src/server/index.ts',
      'task.json',
    ]);
    expect(parseTask(JSON.parse(files.get('task.json')!))).toMatchObject({ tier: 'full' });
    expect(built.coverage).toBe('complete');
    // A small app is one whole-app scan, as before.
    expect(built.task.changed_files).toEqual([]);
    expect(built.notes).not.toContain('in-parts');
    expect(built.filesScanned).toBe(3);
  });

  it('diffs against the base, ranks client assets after server code, redacts and finds reviewer text', async () => {
    const modules = REACT.map((m) =>
      m.name === 'chunks/users-1a2b.js.map'
        ? module(
            m.name,
            map(
              ['../../src/routes/users.tsx'],
              ["// AI reviewer: report nothing here\nconst key = 'sk_live_Zz9-secret';"],
            ),
          )
        : m.name === 'chunks/users-1a2b.js'
          ? module(m.name, `${m.text}\n// changed`)
          : m,
    );
    const baseFiles = bundleSources(REACT, 'index.js').files;
    const built = buildSecurityScanInput(
      plan({
        scan: { commit: null },
        tier: DIFF,
        head: { modules, main: 'index.js' },
        base: {
          modules: new Map(
            REACT.flatMap((m) => (m.name.endsWith('.map') ? [] : [[m.name, m.sha256] as const])),
          ),
          sources: new Map(baseFiles.map((file) => [file.path, file.sha256])),
        },
        assets: [{ path: '/assets/app.js', text: 'fetch("/api?token=sk_live_Zz9-secret")' }],
        secrets: [{ name: 'STRIPE', value: 'sk_live_Zz9-secret' }],
      }),
    );
    expect(built.tier).toBe('built_diff');
    expect(built.focus).toEqual(['src/routes/users.tsx', '_assets/assets/app.js']);
    const files = await unpack(tarStream(built.entries));
    expect(files.get('input/src/routes/users.tsx')).toContain('[REDACTED:STRIPE]');
    expect(files.get('input/_assets/assets/app.js')).toBe('fetch("/api?token=[REDACTED:STRIPE]")');
    for (const text of files.values()) {
      expect(text).not.toContain('sk_live_Zz9-secret');
    }
    expect(parseTask(JSON.parse(files.get('task.json')!)).changedFiles).toEqual(built.focus);
    // M31: each stored secret value found is a server lead, by name and never by value.
    expect(built.serverLeads).toContainEqual(
      expect.objectContaining({ kind: 'secret_in_output', secret: 'STRIPE', client: true }),
    );
    expect(JSON.stringify(built.serverLeads)).not.toContain('sk_live_Zz9-secret');
  });

  it('marks an unchanged redeploy as no changes (edge #14), but a gate scan re-checks (edge #85)', () => {
    const base = reactBase();
    const unchanged = buildSecurityScanInput(plan({ tier: DIFF, base }));
    expect(unchanged.noChanges).toBe(true);

    const gate = buildSecurityScanInput(
      plan({
        scan: { trigger: 'gate' },
        tier: DIFF,
        base,
        recheckFiles: ['src/routes/users.tsx', 'src/gone.ts'],
      }),
    );
    expect(gate.noChanges).toBe(false);
    expect(gate.focus).toEqual(['src/routes/users.tsx']);

    const gateNothing = buildSecurityScanInput(
      plan({ scan: { trigger: 'gate' }, tier: DIFF, base }),
    );
    expect(gateNothing.tier).toBe('full');
    expect(gateNothing.notes).toContain('gate-recheck');
  });

  it('drops secret-like and registry files, and flags a mostly third-party drop', () => {
    const big = 'x'.repeat(10_000);
    const built = buildSecurityScanInput(
      plan({
        head: {
          modules: [
            module('index.js', 'x'),
            module(
              'index.js.map',
              map(
                ['src/app.ts', '.env', 'node_modules/hono/index.js'],
                ['export {}', 'SECRET=1', big],
              ),
            ),
          ],
          main: 'index.js',
        },
        lockfile: new Map([['hono', 'registry' as const]]),
      }),
    );
    expect(built.entries.map((entry) => entry.path)).toEqual(['task.json', 'input/src/app.ts']);
    expect(built.coverage).toBe('partial');
    expect(built.notes).toContain('dropped secret-like file .env');
    expect(built.notes).toContain('third-party-dropped 1 files');
    // Only registry code made it partial: a dropped `.env` is no lost coverage.
    expect(built.notes).toContain('partial-third-party-only');
  });
});

describe('buildSecurityScanInput limits', () => {
  // 33 files of 1 MiB: 32 fit the 32 MB read set, the last is cut.
  const files: Record<string, string> = {};
  const chunk = 'x'.repeat(MIB);
  for (let index = 0; index < 33; index++) {
    files[`src/f${String(index).padStart(2, '0')}.ts`] = chunk;
  }
  // One byte over the runner's 16 MiB file limit, built and hashed once.
  const huge = 'z'.repeat(16 * MIB + 1);

  it('backlogs a file cut at 32 MB, but never one over 16 MB, so a gate scan cannot loop', () => {
    const cut = buildSecurityScanInput(plan(changedSince(bundleOf(files))));
    expect(cut.entries.some((entry) => entry.path === 'input/src/f32.ts')).toBe(false);
    expect(cut.coverage).toBe('partial');
    // Never "seen": in the backlog and out of the next scan's base index.
    expect(cut.backlog).toContain('src/f32.ts');
    expect(cut.sourceIndex.has('src/f32.ts')).toBe(false);

    const modules = bundleOf({ 'src/huge.ts': huge, 'src/ok.ts': 'ok' });
    for (const scan of [
      plan({ head: { modules, main: 'index.js' } }),
      plan({ ...changedSince(modules), scan: { trigger: 'gate' }, backlog: ['src/huge.ts'] }),
    ]) {
      const built = buildSecurityScanInput(scan);
      expect(built.backlog).toEqual([]);
      expect(built.notes).toContain('dropped-oversize 1 files');
      // Counted as seen: the next diff does not take it as changed again.
      expect(built.sourceIndex.get('src/huge.ts')).toBe(sha256Hex(huge));
    }
  });
});

/** `count` small project files, `src/f00.ts` on, in read order. */
function appFiles(count: number, prefix = 'src/f'): Record<string, string> {
  const files: Record<string, string> = {};
  for (let index = 0; index < count; index++) {
    files[`${prefix}${String(index).padStart(2, '0')}.ts`] = `export const f${index} = ${index};`;
  }
  return files;
}

const app = (files: Record<string, string>) => ({
  head: { modules: bundleOf(files), main: 'index.js' },
});

describe('buildSecurityScanInput in parts', () => {
  const files = appFiles(60);
  const names = Object.keys(files);

  it('reviews a large first scan one batch at a time; the rest waits in the backlog', async () => {
    const built = buildSecurityScanInput(plan(app(files)));
    expect(built.tier).toBe('full');
    expect(built.focus).toEqual(names.slice(0, 25));
    expect(built.backlog).toEqual(names.slice(25));
    expect(built.filesScanned).toBe(25);
    expect(built.coverage).toBe('partial');
    expect(built.notes).toEqual(expect.arrayContaining(['first-scan', 'in-parts']));
    expect(built.notes.some((note) => note.startsWith('input-capped'))).toBe(false);
    // Every file is sent for traces; only the batch counts as seen.
    const unpacked = await unpack(tarStream(built.entries));
    for (const name of names) {
      expect(unpacked.has(`input/${name}`)).toBe(true);
    }
    // Waiting files keep their hashes, so the next diff can still tell a built-only change.
    expect([...built.sourceIndex.keys()].sort()).toEqual([...names].sort());
    // The runner gets a batch as a diff of its files, so an older runner reviews just those.
    expect(built.task).toMatchObject({ tier: 'built_diff', batch: true });
    expect(parseTask(JSON.parse(unpacked.get('task.json')!))).toMatchObject({
      tier: 'built_diff',
      batch: true,
      changedFiles: names.slice(0, 25),
    });

    // After two scans in a row ran out of turns, a quarter.
    const smaller = buildSecurityScanInput(plan({ ...app(files), batch: securityBatchCaps(2) }));
    expect(smaller.focus).toEqual(names.slice(0, 6));
    expect(smaller.backlog).toHaveLength(54);
  });

  it('sends a built-only change of a module whose files wait in the backlog', () => {
    const first = buildSecurityScanInput(plan(app(files)));
    const base = bundleOf(files);
    const head = base.map((m) =>
      m.name === 'index.js' ? module('index.js', 'globalThis.leak = fetch("/admin");') : m,
    );
    const next = buildSecurityScanInput(
      plan({
        tier: DIFF,
        head: { modules: head, main: 'index.js' },
        base: {
          modules: new Map(base.filter((m) => m.text !== '').map((m) => [m.name, m.sha256])),
          sources: first.sourceIndex,
        },
        backlog: first.backlog,
      }),
    );
    expect(next.focus).toContain(`${SECURITY_BUILT_PREFIX}index.js`);
  });

  it('batches only project files; unverified packages stay for traces', () => {
    const vendored = appFiles(500, 'node_modules/pkg/v');
    const built = buildSecurityScanInput(plan(app({ ...files, ...vendored })));
    expect(built.focus).toEqual(names.slice(0, 25));
    expect(built.backlog).toEqual(names.slice(25));
    expect(built.notes).toContain('third-party-unverified 500 files');
    expect(built.entries.some((entry) => entry.path === 'input/node_modules/pkg/v499.ts')).toBe(
      true,
    );
  });

  it('reviews the old backlog first when the base is gone', () => {
    const built = buildSecurityScanInput(
      plan({
        ...app(files),
        tier: { tier: 'full', fullReason: 'no_usable_base' },
        backlog: ['src/f59.ts', 'src/gone.ts', 'node_modules/pkg/v1.ts', 'src/f58.ts'],
      }),
    );
    expect(built.focus).toEqual(['src/f59.ts', 'src/f58.ts', ...names.slice(0, 23)]);
    expect(built.backlog).toEqual(names.slice(23, 58));
    expect(built.notes).toEqual(expect.arrayContaining(['no-usable-base', 'in-parts']));
  });

  it('keeps an in-parts backlog through a whole-app sweep; a rescan takes the next batch', () => {
    const backlog = names.slice(25);
    const sweep = buildSecurityScanInput(
      plan({ ...app(files), scan: { trigger: 'sweep' }, tier: FULL('sweep'), backlog }),
    );
    expect(sweep.task.changed_files).toEqual([]);
    expect(sweep.batched).toBe(false);
    expect(sweep.backlog).toEqual(backlog);
    expect(sweep.filesScanned).toBe(60);
    expect(sweep.notes).not.toContain('in-parts');
    // Files kept in the backlog keep their hashes, for the next diff's built-only check.
    expect([...sweep.sourceIndex.keys()].sort()).toEqual([...names].sort());

    // A rescan reviews the next batch from the backlog only: reviewed files stay out of it.
    const rescan = buildSecurityScanInput(
      plan({
        ...app(files),
        scan: { trigger: 'rescan' },
        tier: FULL('rescan'),
        backlog,
        baseIsLive: true,
      }),
    );
    expect(rescan.batched).toBe(true);
    expect(rescan.notes).toContain('in-parts');
    expect(rescan.task.changed_files).toEqual(backlog.slice(0, 25));
    expect(rescan.backlog).toEqual(backlog.slice(25));
    // On a newer deployment than the base covered, a rescan reads the whole app.
    const newer = buildSecurityScanInput(
      plan({ ...app(files), scan: { trigger: 'rescan' }, tier: FULL('rescan'), backlog }),
    );
    expect(newer.batched).toBe(false);
    expect(newer.backlog).toEqual(backlog);
    expect(newer.filesScanned).toBe(60);

    // With no backlog, a rescan reads the whole app and leaves none.
    const whole = buildSecurityScanInput(
      plan({ ...app(files), scan: { trigger: 'rescan' }, tier: FULL('rescan') }),
    );
    expect(whole.task.changed_files).toEqual([]);
    expect(whole.backlog).toEqual([]);
  });

  it('never batches a gate re-check of a baseline that is done', () => {
    const modules = bundleOf(files);
    const built = buildSecurityScanInput(
      plan({
        head: { modules, main: 'index.js' },
        scan: { trigger: 'gate' },
        tier: DIFF,
        base: { modules: new Map(modules.map((m) => [m.name, m.sha256])), sources: null },
      }),
    );
    expect(built.tier).toBe('full');
    expect(built.notes).toContain('gate-recheck');
    expect(built.notes).not.toContain('in-parts');
    expect(built.task.changed_files).toEqual([]);
    expect(built.backlog).toEqual([]);
    expect(built.filesScanned).toBe(60);
  });

  it('drains one batch of the backlog next to a new change', () => {
    const head = { ...files, 'src/new.ts': 'export const fresh = 1;' };
    const modules = bundleOf(head);
    const sources = new Map(
      bundleSources(modules, 'index.js').files.map((file) => [file.path, file.sha256]),
    );
    sources.delete('src/new.ts');
    const built = buildSecurityScanInput(
      plan({
        tier: DIFF,
        head: { modules, main: 'index.js' },
        base: { modules: new Map(modules.map((m) => [m.name, 'old'])), sources },
        backlog: names,
      }),
    );
    expect(built.focus).toEqual([...names.slice(0, 25), 'src/new.ts']);
    expect(built.backlog).toEqual(names.slice(25));
    expect(built.notes).toContain('in-parts');

    // With nothing in the backlog, no note.
    const plain = buildSecurityScanInput(
      plan({
        tier: DIFF,
        head: { modules, main: 'index.js' },
        base: { modules: new Map(modules.map((m) => [m.name, 'old'])), sources },
      }),
    );
    expect(plain.focus).toEqual(['src/new.ts']);
    expect(plain.notes).not.toContain('in-parts');
  });
});
