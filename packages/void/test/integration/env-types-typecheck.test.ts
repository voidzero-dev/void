import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vite-plus/test';
import { createIsolatedPlayground } from '../../../../test/integration-helpers.ts';
import type { IsolatedPlayground } from '../../../../test/integration-helpers.ts';
import { generateBindingTypes } from '../../src/codegen/binding-types.ts';
import { generateEnvTypes } from '../../src/codegen/env-types.ts';

const workspaceRoot = join(import.meta.dirname, '..', '..', '..', '..');
const roots: Array<string> = [];
// The fixtures nest in a copy of kitchen-sink: writing them into the source playground would
// change the inputs of the workspace build and of other test files.
let playground: IsolatedPlayground;

beforeAll(() => {
  playground = createIsolatedPlayground(workspaceRoot, 'playground/kitchen-sink');
});

afterAll(() => {
  playground?.cleanup();
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('generated env types in a consumer project', () => {
  // `wrangler types` declares an assets binding as `ASSETS: Fetcher`, which must merge with Void's.
  it.each([
    ['', '', false],
    [
      ' next to wrangler types output',
      'declare global { namespace Cloudflare { interface Env { ASSETS: Fetcher } } }\n',
      true,
    ],
  ] as const)(
    'types schema keys and ASSETS on both env and handler c.env%s',
    (_, wranglerTypes, inferredImages) => {
      // This nested fixture resolves the workspace's installed void package just
      // as a consumer does, while keeping its source out of the playground routes.
      const root = mkdtempSync(join(playground.root, '.tmp-env-types-'));
      roots.push(root);
      const envFile = join(root, 'env.ts');
      const outDir = join(root, '.void');
      mkdirSync(outDir);
      writeFileSync(
        envFile,
        'import { defineEnv, string } from "void/env";\n' +
          'export default defineEnv({ API_SECRET: string() });\n',
      );
      writeFileSync(join(outDir, 'env.d.ts'), generateEnvTypes(envFile, outDir).dts);
      writeFileSync(
        join(outDir, 'bindings.d.ts'),
        generateBindingTypes(
          {
            cloudflare: {
              ratelimits: [{ name: 'MY_RATE_LIMITER' }],
              services: [{ binding: 'AUTH' }],
              ...(!inferredImages && { images: { binding: 'IMAGES' } }),
            },
          },
          [],
          false,
          inferredImages,
        )!,
      );
      writeFileSync(
        join(root, 'handler.ts'),
        'import { defineHandler } from "void";\n' +
          'import type { CloudBindings } from "void";\n' +
          'declare module "void" { interface CloudBindings { AUTH: Fetcher & { check(): Promise<boolean> } } }\n' +
          'import { env } from "void/env";\n' +
          'const direct: string = env.API_SECRET;\n' +
          'export const GET = defineHandler((c) => c.text(direct + c.env.API_SECRET.toUpperCase()));\n' +
          'export const POST = defineHandler((c) => c.env.ASSETS.fetch(c.req.raw));\n' +
          'export const PATCH = defineHandler(c => {\n' +
          '  c.env.MY_RATE_LIMITER.limit({ key: "me" });\n' +
          '  c.env.AUTH.check();\n' +
          '  // @ts-expect-error the key must be a string\n' +
          '  c.env.MY_RATE_LIMITER.limit({ key: 123 });\n' +
          '  // @ts-expect-error undeclared bindings remain unknown\n' +
          '  c.env.MISSING.fetch(c.req.raw);\n' +
          '  return {};\n' +
          '});\n' +
          'export const OPTIONS = defineHandler(async (c) => {\n' +
          '  const result = await c.env.IMAGES.input(c.req.raw.body!).transform({ width: 64 }).output({ format: "image/webp" });\n' +
          '  // @ts-expect-error a Void platform returns a promise, so the response needs await\n' +
          '  if (result.response().status !== 200) throw new Error("unreachable");\n' +
          '  // @ts-expect-error Cloudflare returns a Response, which has no then()\n' +
          '  void result.response().then((response) => response.status);\n' +
          '  const { format } = await c.env.IMAGES.info(c.req.raw.body!);\n' +
          '  return new Response(await result.image(), { status: (await result.response()).status, headers: { "Content-Type": await result.contentType(), "X-Source-Format": format } });\n' +
          '});\n' +
          'export const rate = (env: CloudBindings) => env.MY_RATE_LIMITER.limit({ key: "me" });\n' +
          '// @ts-expect-error Node, Bun and Deno targets fetch assets only by Request.\n' +
          'export const PUT = defineHandler((c) => c.env.ASSETS.fetch("/logo.png"));\n' +
          'export const fetchAsset = (bindings: Cloudflare.Env) => bindings.ASSETS.fetch("https://app.test/");\n' +
          wranglerTypes,
      );
      writeFileSync(
        join(root, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            skipLibCheck: true,
            noEmit: true,
          },
          files: ['env.ts', '.void/env.d.ts', '.void/bindings.d.ts', 'handler.ts'],
        }),
      );

      const result = spawnSync(
        process.execPath,
        [join(workspaceRoot, 'node_modules/tsrs/bin/tsrs'), '--project', root],
        { encoding: 'utf8' },
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
    },
  );
});
