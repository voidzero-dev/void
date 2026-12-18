import { mkdir, readFile, rm, writeFile as fsWriteFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, beforeEach, afterEach } from 'vite-plus/test';

/** Keep import discovery and environment selection covered by every JSX adapter. */
export function defineIslandsPluginTests(
  islandsPlugin: (pagesDir: string) => ReadonlyArray<unknown>,
  root: string,
  transformedIslandMarker: string,
): void {
  const TMP = root;
  const PAGES_DIR = join(TMP, 'pages');
  type HookWithHandler<T> = { handler: T };
  type IslandsPluginHooks = {
    configResolved?: (config: {
      root: string;
      command: 'serve' | 'build';
      plugins: ReadonlyArray<unknown>;
    }) => void;
    buildStart?: (() => Promise<void>) | HookWithHandler<() => Promise<void>>;
    load?:
      | ((id: string) => string | undefined)
      | HookWithHandler<(id: string) => string | undefined>;
    transform?:
      | ((code: string, id: string) => { code: string; map: null } | undefined)
      | HookWithHandler<(code: string, id: string) => { code: string; map: null } | undefined>;
  };

  async function writeFile(relativePath: string, content: string): Promise<void> {
    const full = join(PAGES_DIR, relativePath);
    await mkdir(join(full, '..'), { recursive: true });
    await fsWriteFile(full, content);
  }

  function setupPlugin(options?: { dev?: boolean }) {
    const plugins = islandsPlugin(PAGES_DIR);
    const plugin = plugins[0] as IslandsPluginHooks;

    const command: 'build' | 'serve' = options?.dev ? 'serve' : 'build';
    const config = { root: TMP, command, plugins: [] };
    plugin.configResolved?.(config);

    return {
      buildStart: async () => {
        if (typeof plugin.buildStart === 'function') {
          await plugin.buildStart.call({});
        } else {
          await plugin.buildStart?.handler.call({});
        }
      },
      loadClientEntry: (): string | undefined => {
        if (typeof plugin.load === 'function') {
          return plugin.load('\0virtual:void-islands-client');
        }
        return plugin.load?.handler('\0virtual:void-islands-client');
      },
      transform: (code: string, id: string): { code: string; map: null } | undefined => {
        if (typeof plugin.transform === 'function') {
          return plugin.transform.call({ warn() {} }, code, id);
        }
        return plugin.transform?.handler.call({ warn() {} }, code, id);
      },
    };
  }

  describe('islandsPlugin — layout island import scanning', () => {
    beforeEach(async () => {
      await mkdir(PAGES_DIR, { recursive: true });
    });

    afterEach(async () => {
      await rm(TMP, { recursive: true, force: true });
    });

    it('pre-scans island imports from island layouts into the manifest', async () => {
      await writeFile(
        'blog/layout.island.tsx',
        `import Counter from "../_components/Counter" with { island: "load" }
export default function Layout({ children }) { return <div><Counter />{children}</div>; }`,
      );
      await writeFile(
        'blog/index.island.tsx',
        `export default function Blog() { return <div>Blog</div>; }`,
      );
      await writeFile(
        '_components/Counter.tsx',
        `export default function Counter() { return <button>0</button>; }`,
      );

      const { buildStart, loadClientEntry } = setupPlugin();
      await buildStart();
      const clientEntry = loadClientEntry();

      expect(clientEntry).toBeDefined();
      expect(clientEntry).toContain('pages/_components/Counter');
    });

    it('pre-scans island imports from island pages into the manifest', async () => {
      await writeFile(
        'index.island.tsx',
        `import Toggle from "./Toggle" with { island: "idle" }
export default function Home() { return <Toggle />; }`,
      );
      await writeFile(
        'Toggle.tsx',
        `export default function Toggle() { return <button>off</button>; }`,
      );

      const { buildStart, loadClientEntry } = setupPlugin();
      await buildStart();
      const clientEntry = loadClientEntry();

      expect(clientEntry).toBeDefined();
      expect(clientEntry).toContain('pages/Toggle');
    });

    it('copies static stylesheet imports into the production client entry', async () => {
      await writeFile(
        'index.island.tsx',
        `import './first.css';
export default function Home() { return <div>Home</div>; }`,
      );
      const { buildStart, loadClientEntry } = setupPlugin();
      await buildStart();
      const clientEntry = loadClientEntry();
      expect(clientEntry).toContain('first.css');
    });

    it('handles multiline island import attributes with trailing commas', async () => {
      await writeFile(
        'index.island.tsx',
        `import Counter from "./Counter" with {
  island: "load",
}
export default function Home() { return <Counter />; }`,
      );
      await writeFile(
        'Counter.tsx',
        `export default function Counter() { return <button>0</button>; }`,
      );

      const { buildStart, loadClientEntry, transform } = setupPlugin();
      await buildStart();
      const clientEntry = loadClientEntry();
      const transformed = transform(
        await readFile(join(PAGES_DIR, 'index.island.tsx'), 'utf8'),
        join(PAGES_DIR, 'index.island.tsx'),
      );

      expect(clientEntry).toBeDefined();
      expect(clientEntry).toContain('pages/Counter');
      expect(transformed?.code).toContain(transformedIslandMarker);
    });

    it('pre-scans island imports from named island layouts into the manifest', async () => {
      await writeFile(
        '_layouts/sidebar.island.tsx',
        `import Clock from "../_components/Clock" with { island: "load" }
export default function Sidebar({ children }) { return <div><Clock />{children}</div>; }`,
      );
      await writeFile(
        '_components/Clock.tsx',
        `export default function Clock() { return <span>12:00</span>; }`,
      );
      await writeFile(
        'index.island.tsx',
        `export const layout = "sidebar"
export default function Home() { return <div>Home</div>; }`,
      );

      const { buildStart, loadClientEntry } = setupPlugin();
      await buildStart();
      const clientEntry = loadClientEntry();

      expect(clientEntry).toBeDefined();
      expect(clientEntry).toContain('pages/_components/Clock');
    });

    it('skips non-island layouts during pre-scan', async () => {
      await writeFile(
        'layout.tsx',
        `import Sidebar from "./Sidebar" with { island: "load" }
export default function Layout({ children }) { return <div>{children}</div>; }`,
      );
      await writeFile(
        'index.island.tsx',
        `export default function Home() { return <div>Home</div>; }`,
      );
      await writeFile('Sidebar.tsx', `export default function Sidebar() { return <aside />; }`);

      const { buildStart, loadClientEntry } = setupPlugin();
      await buildStart();
      const clientEntry = loadClientEntry();

      expect(clientEntry).not.toContain('Sidebar');
    });
  });

  describe('islandsPlugin — environment suffixes', () => {
    beforeEach(async () => {
      await mkdir(PAGES_DIR, { recursive: true });
    });

    afterEach(async () => {
      await rm(TMP, { recursive: true, force: true });
    });

    it('registers no .dev island page in a build', async () => {
      await writeFile(
        'x.dev.island.tsx',
        `import Toggle from "./Toggle" with { island: "load" }
export default function X() { return <Toggle />; }`,
      );
      await writeFile(
        'Toggle.tsx',
        `export default function Toggle() { return <button>off</button>; }`,
      );

      const { buildStart, loadClientEntry } = setupPlugin();
      await buildStart();

      expect(loadClientEntry()).not.toContain('pages/Toggle');
    });

    it('registers the .prod island page of a .dev + .prod pair in a build', async () => {
      await writeFile(
        'x.dev.island.tsx',
        `import Toggle from "./Toggle" with { island: "load" }
export default function X() { return <Toggle />; }`,
      );
      await writeFile(
        'x.prod.island.tsx',
        `import Counter from "./Counter" with { island: "load" }
export default function X() { return <Counter />; }`,
      );
      await writeFile(
        'Toggle.tsx',
        `export default function Toggle() { return <button>off</button>; }`,
      );
      await writeFile(
        'Counter.tsx',
        `export default function Counter() { return <button>0</button>; }`,
      );

      const { buildStart, loadClientEntry } = setupPlugin();
      await buildStart();
      const clientEntry = loadClientEntry();

      expect(clientEntry).toContain('pages/Counter');
      expect(clientEntry).not.toContain('pages/Toggle');
    });

    it('registers the .dev island page of a .dev + .prod pair in dev', async () => {
      await writeFile(
        'x.dev.island.tsx',
        `import Toggle from "./Toggle" with { island: "load" }
export default function X() { return <Toggle />; }`,
      );
      await writeFile(
        'x.prod.island.tsx',
        `import Counter from "./Counter" with { island: "load" }
export default function X() { return <Counter />; }`,
      );
      await writeFile(
        'Toggle.tsx',
        `export default function Toggle() { return <button>off</button>; }`,
      );
      await writeFile(
        'Counter.tsx',
        `export default function Counter() { return <button>0</button>; }`,
      );

      const { buildStart, loadClientEntry } = setupPlugin({ dev: true });
      await buildStart();
      const clientEntry = loadClientEntry();

      expect(clientEntry).toContain('pages/Toggle');
      expect(clientEntry).not.toContain('pages/Counter');
    });
  });
}
