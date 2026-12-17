// Measures what a dev save and a build cost a generated Pages app: CPU time, directory reads,
// parses and config evaluations. Run it from the repository root after `vp run build:all`:
//
//   node packages/void/scripts/bench-project-model.mjs <react|vue> <pages> [saves]
//
// It writes the app to playground-local/.bench, links the dependencies of the matching
// playground, starts a dev server in this process, saves one page `saves` times, then runs
// `vp build` once. Every save and build is measured; nothing is replayed from a cache.
/* oxlint-disable typescript/no-unsafe-return -- The counters wrap fs and the parser binding and return what they return. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { join, resolve } from 'pathslash';

const [framework = 'react', pageArg = '300', saveArg = '10'] = process.argv.slice(2);
const pageCount = Number(pageArg);
const saveCount = Number(saveArg);
if (framework !== 'react' && framework !== 'vue') {
  throw new Error('Pass react or vue.');
}
const repo = resolve(import.meta.dirname, '../../..');
const playground = join(repo, 'playground', `${framework}-pages`);
const root = join(repo, 'playground-local', '.bench', `${framework}-${pageCount}`);
const configLog = join(repo, 'playground-local', '.bench', `${framework}-${pageCount}.config-log`);

// Count directory reads and Void's parses. A caller in Void's or an adapter's dist is Void's.
const ownCode = /[\\/]packages[\\/](void|react|vue|svelte|solid)[\\/]dist[\\/]/;
const counts = { readdir: 0, voidReaddir: 0, parse: 0, voidParse: 0 };
// VOID_BENCH_TRACE=1 prints where each of Void's calls during a save comes from.
const trace = process.env.VOID_BENCH_TRACE === '1';
let tracing = false;
function countCall(kind) {
  counts[kind] += 1;
  const stack = new Error().stack ?? '';
  if (ownCode.test(stack)) {
    counts[kind === 'parse' ? 'voidParse' : 'voidReaddir'] += 1;
    if (trace && tracing) {
      const frames = stack.split('\n').filter((line) => ownCode.test(line));
      console.error(`[${kind}]`, frames.slice(0, 4).join(' <- '));
    }
  }
}
for (const name of ['readdirSync', 'readdir', 'opendirSync', 'opendir']) {
  const original = fs[name];
  fs[name] = function (...args) {
    countCall('readdir');
    return original.apply(this, args);
  };
}
for (const name of ['readdir', 'opendir']) {
  const original = fs.promises[name];
  fs.promises[name] = function (...args) {
    countCall('readdir');
    return original.apply(this, args);
  };
}
syncBuiltinESMExports();

// Vite's `parseSync` calls the Rolldown binding's export on each call, so wrapping it there
// counts every parse, whichever module imported `parseSync`.
function countParses() {
  const vite = fs.realpathSync(join(playground, 'node_modules', 'vite'));
  const shared = join(vite, 'dist', 'rolldown', 'shared');
  const bindingModule = fs.readdirSync(shared).find((file) => /^binding-.*\.mjs$/.test(file));
  const requireFromVite = createRequire(join(shared, bindingModule));
  const binding = requireFromVite(`@voidzero-dev/vite-plus-${process.platform}-${process.arch}`);
  const parseSync = binding.parseSync;
  binding.parseSync = function (...args) {
    countCall('parse');
    return parseSync.apply(this, args);
  };
}
countParses();
{
  const vite = await import(
    pathToFileURL(createRequire(join(playground, 'package.json')).resolve('vite')).href
  );
  vite.parseSync('probe.ts', 'export {}');
  if (counts.parse !== 1) {
    throw new Error('The parse counter missed a parse.');
  }
}

function writeApp() {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(join(root, 'node_modules'), { recursive: true });
  for (const entry of fs.readdirSync(join(playground, 'node_modules'), { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.bin') {
      continue;
    }
    const source = join(playground, 'node_modules', entry.name);
    if (entry.name.startsWith('@')) {
      fs.mkdirSync(join(root, 'node_modules', entry.name));
      for (const name of fs.readdirSync(source)) {
        fs.symlinkSync(
          fs.realpathSync(join(source, name)),
          join(root, 'node_modules', entry.name, name),
        );
      }
    } else {
      fs.symlinkSync(fs.realpathSync(source), join(root, 'node_modules', entry.name));
    }
  }
  const write = (path, source) => {
    fs.mkdirSync(join(root, path, '..'), { recursive: true });
    fs.writeFileSync(join(root, path), source);
  };
  write(
    'package.json',
    JSON.stringify({ name: `bench-${framework}`, private: true, type: 'module' }),
  );
  write(
    'void.config.ts',
    [
      "import { appendFileSync } from 'node:fs';",
      "import { defineConfig } from 'void/config';",
      "if (process.env.VOID_BENCH_CONFIG_LOG) appendFileSync(process.env.VOID_BENCH_CONFIG_LOG, 'x');",
      "export default defineConfig({ worker: { compatibility_date: '2026-02-24' } });",
      '',
    ].join('\n'),
  );
  write(
    'vite.config.ts',
    framework === 'react'
      ? "import { voidReact } from '@void/react/plugin';\nimport { voidPlugin } from 'void';\nexport default { plugins: [voidPlugin(), voidReact()] };\n"
      : "import { voidVue } from '@void/vue/plugin';\nimport { voidPlugin } from 'void';\nexport default { plugins: [voidPlugin(), voidVue()] };\n",
  );
  write('tsconfig.json', JSON.stringify({ compilerOptions: { jsx: 'react-jsx', strict: true } }));
  const extension = framework === 'react' ? 'tsx' : 'vue';
  const component = (title) =>
    framework === 'react'
      ? `export default function Page() {\n  return <main><h1>${title}</h1></main>;\n}\n`
      : `<template>\n  <main><h1>${title}</h1></main>\n</template>\n`;
  write(
    `pages/layout.${extension}`,
    framework === 'react'
      ? 'export default function Layout({ children }: { children: React.ReactNode }) {\n  return <div>{children}</div>;\n}\n'
      : '<template>\n  <div><slot /></div>\n</template>\n',
  );
  write(`pages/index.${extension}`, component('Home'));
  for (let index = 0; index < pageCount; index++) {
    const path = `pages/section-${index % 10}/page-${index}`;
    write(`${path}.${extension}`, component(`Page ${index}`));
    if (index % 3 === 0) {
      write(
        `${path}.server.ts`,
        `import { defineHandler } from 'void';\nexport const loader = defineHandler(() => ({ index: ${index} }));\n`,
      );
    }
  }
  for (let index = 0; index < 10; index++) {
    write(
      `routes/api/item-${index}.ts`,
      `export const GET = () => Response.json({ index: ${index} });\n`,
    );
  }
}

const settle = (ms) =>
  new Promise((done) => {
    setTimeout(done, ms);
  });
const WINDOW_MS = 1500;

async function measureDev() {
  process.chdir(root);
  const vite = await import(
    pathToFileURL(createRequire(join(root, 'package.json')).resolve('vite')).href
  );
  const server = await vite.createServer({
    root,
    configFile: join(root, 'vite.config.ts'),
    logLevel: 'warn',
    server: { host: '127.0.0.1', port: 0 },
  });
  await server.listen();
  const url = new URL('/section-5/page-5', server.resolvedUrls.local[0]);
  const page = join(root, `pages/section-5/page-5.${framework === 'react' ? 'tsx' : 'vue'}`);
  const original = fs.readFileSync(page, 'utf8');
  const warm = await fetch(url);
  if (!warm.ok) {
    throw new Error(`GET ${url} answered ${warm.status}: ${await warm.text()}`);
  }
  await settle(3000);

  // Idle CPU over the same window, to subtract from each save.
  let cpu = process.cpuUsage();
  await settle(WINDOW_MS);
  const idle = process.cpuUsage(cpu);
  const idleMs = (idle.user + idle.system) / 1000;

  const saves = [];
  for (let save = 0; save < saveCount; save++) {
    const text = `Page 5 edit ${save}`;
    Object.assign(counts, { readdir: 0, voidReaddir: 0, parse: 0, voidParse: 0 });
    const evaluations = fs.existsSync(configLog) ? fs.readFileSync(configLog, 'utf8').length : 0;
    cpu = process.cpuUsage();
    tracing = true;
    fs.writeFileSync(page, original.replace('Page 5', text));
    await settle(WINDOW_MS);
    tracing = false;
    const used = process.cpuUsage(cpu);
    const measured = { ...counts };
    const configEvaluations =
      (fs.existsSync(configLog) ? fs.readFileSync(configLog, 'utf8').length : 0) - evaluations;
    if (!(await (await fetch(url)).text()).includes(text)) {
      throw new Error(`The dev server did not render the save "${text}".`);
    }
    await settle(500);
    // Save again and time it to the first response that shows it.
    const timed = `Page 5 timed ${save}`;
    const start = performance.now();
    fs.writeFileSync(page, original.replace('Page 5', timed));
    let latency;
    for (;;) {
      if ((await (await fetch(url)).text()).includes(timed)) {
        latency = performance.now() - start;
        break;
      }
      await settle(10);
    }
    saves.push({
      cpuMs: Math.max(0, (used.user + used.system) / 1000 - idleMs),
      latencyMs: latency,
      ...measured,
      configEvaluations,
    });
    await settle(500);
  }
  fs.writeFileSync(page, original);
  await server.close();
  return saves;
}

function measureBuild() {
  fs.rmSync(configLog, { force: true });
  const start = performance.now();
  const result = spawnSync(join(root, 'node_modules', '.bin', 'vp'), ['build'], {
    cwd: root,
    env: { ...process.env, VOID_BENCH_CONFIG_LOG: configLog, NO_COLOR: '1' },
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`vp build failed:\n${result.stdout}\n${result.stderr}`);
  }
  return {
    ms: performance.now() - start,
    configEvaluations: fs.readFileSync(configLog, 'utf8').length,
  };
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

writeApp();
process.env.VOID_BENCH_CONFIG_LOG = configLog;
fs.rmSync(configLog, { force: true });
const saves = await measureDev();
const build = measureBuild();
const summary = {
  app: `${framework}, ${pageCount} pages`,
  saves: saves.length,
  medianCpuMsPerSave: Math.round(median(saves.map((save) => save.cpuMs))),
  medianLatencyMs: Math.round(median(saves.map((save) => save.latencyMs))),
  readdirPerSave: median(saves.map((save) => save.readdir)),
  voidReaddirPerSave: median(saves.map((save) => save.voidReaddir)),
  voidParsePerSave: median(saves.map((save) => save.voidParse)),
  configEvaluationsPerSave: median(saves.map((save) => save.configEvaluations)),
  buildMs: Math.round(build.ms),
  buildConfigEvaluations: build.configEvaluations,
};
console.log(JSON.stringify({ summary, saves }, null, 2));
process.exit(0);
