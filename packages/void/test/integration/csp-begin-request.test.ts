/** `csp` in a built app whose route rewrites inside `beginRequest()`. */
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vite-plus/test';
import { execFileAsync } from '../../../../test/child-process.ts';
import { createPackageFixtureDir } from '../../../../test/fixture-dir.ts';
import { createTestApp } from '../../src/testing/index.ts';
import type { TestApp } from '../../src/testing/index.ts';

const packageRoot = join(import.meta.dirname, '../..');

let root: string;
let app: TestApp;

beforeAll(async () => {
  root = await createPackageFixtureDir(packageRoot, 'csp-begin-request-');
  const files = {
    'package.json': '{"name":"csp-begin-request","type":"module"}',
    'vite.config.ts':
      "import { voidPlugin } from 'void'; export default { plugins: [voidPlugin()] };",
    'void.config.ts': 'export default { csp: true };',
    'routes/old.ts': `import { beginRequest, defineHandler } from 'void';
export const GET = defineHandler((c) => beginRequest(() => c.rewrite('/target')));
`,
    'routes/target.ts': `import { defineHandler } from 'void';
export const GET = defineHandler((c) =>
  c.html('<script nonce="' + c.get('secureHeadersNonce') + '">document.title = "ran"</script>'),
);
`,
  };
  await Promise.all(
    Object.entries(files).map(async ([name, source]) => {
      await mkdir(dirname(join(root, name)), { recursive: true });
      await writeFile(join(root, name), source);
    }),
  );
  await mkdir(join(root, 'node_modules'));
  await symlink(packageRoot, join(root, 'node_modules/void'), 'junction');
  await execFileAsync('vp', ['build'], { cwd: root, stdio: 'pipe' });
  app = await createTestApp({ root });
}, 60_000);

afterAll(async () => {
  await app?.dispose();
  await rm(root, { recursive: true, force: true });
});

it('sends one policy, with the nonce of the page it rewrote to', async () => {
  const response = await app.fetch('/old');
  const nonce = /nonce="([^"]+)"/.exec(await response.text())?.[1];
  const policy = response.headers.get('content-security-policy');
  expect(nonce).toBeDefined();
  // Policies are joined with ", ". One policy names its nonce in several directives.
  expect(policy?.split(', ')).toHaveLength(1);
  expect(new Set(policy?.match(/'nonce-[^']+'/g))).toEqual(new Set([`'nonce-${nonce}'`]));
});
