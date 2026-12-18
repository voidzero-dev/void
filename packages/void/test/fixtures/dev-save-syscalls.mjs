// Starts a dev server for the Pages app at argv[2] in this process, saves a page component, a
// page loader and an API route, and prints the directory reads Void made for each save as JSON.
// Each save is followed by requests until the dev server serves it, so the count covers all the
// work the save caused.
/* oxlint-disable typescript/no-unsafe-return -- The counters wrap fs and return what it returns. */
import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.argv[2];
// A caller in Void's or an adapter's built package is Void's.
const ownCode = /[\\/]packages[\\/](?:void|react|vue|svelte|solid)[\\/]dist[\\/]/;
let reads = [];
for (const name of ['readdirSync', 'readdir', 'opendirSync', 'opendir']) {
  const original = fs[name];
  fs[name] = function (...args) {
    record(args[0]);
    return original.apply(this, args);
  };
}
for (const name of ['readdir', 'opendir']) {
  const original = fs.promises[name];
  fs.promises[name] = function (...args) {
    record(args[0]);
    return original.apply(this, args);
  };
}
syncBuiltinESMExports();

function record(path) {
  const stack = new Error('readdir').stack ?? '';
  if (ownCode.test(stack)) {
    const caller = stack.split('\n').find((line) => ownCode.test(line));
    reads.push(`${String(path)} from ${caller?.trim()}`);
  }
}

const settle = (ms) =>
  new Promise((done) => {
    setTimeout(done, ms);
  });

process.chdir(root);
const vite = await import(
  pathToFileURL(createRequire(join(root, 'package.json')).resolve('vite')).href
);
const server = await vite.createServer({
  root,
  configFile: join(root, 'vite.config.ts'),
  logLevel: 'error',
  server: { host: '127.0.0.1', port: 0 },
});
await server.listen();
const origin = server.resolvedUrls.local[0];

/** Rewrite `file` and request `path` until the response shows `marker`. */
async function save(file, from, to, path, marker) {
  const source = fs.readFileSync(join(root, file), 'utf8');
  if (!source.includes(from)) {
    throw new Error(`${file} does not contain ${from}`);
  }
  fs.writeFileSync(join(root, file), source.replace(from, to));
  const deadline = Date.now() + 30_000;
  for (;;) {
    const response = await fetch(new URL(path, origin));
    if ((await response.text()).includes(marker)) {
      break;
    }
    if (Date.now() > deadline) {
      throw new Error(`The dev server did not serve the save to ${file}.`);
    }
    await settle(20);
  }
  // Let anything the save scheduled after the response finish.
  await settle(500);
}

const saves = [
  ['pages/index.tsx', 'Welcome', 'Welcome edited', '/', 'Welcome edited'],
  ['pages/index.server.ts', "title: 'Home'", "title: 'Home edited'", '/', 'Home edited'],
  ['routes/api/health.ts', "status: 'ok'", "status: 'edited'", '/api/health', 'edited'],
];
const result = {};
try {
  await fetch(new URL('/', origin));
  // The first save may read directories that nothing listed before the dev server watched them.
  await save('pages/index.tsx', 'Welcome', 'Warm', '/', 'Warm');
  await save('pages/index.tsx', 'Warm', 'Welcome', '/', 'Welcome');
  for (const [file, from, to, path, marker] of saves) {
    reads = [];
    await save(file, from, to, path, marker);
    result[file] = reads;
  }
} finally {
  await server.close();
}
console.log(JSON.stringify(result));
