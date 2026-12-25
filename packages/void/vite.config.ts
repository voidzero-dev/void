import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite-plus';
import packageJson from './package.json' with { type: 'json' };

const WORKERS_TYPES_REFERENCE = '/// <reference types="@cloudflare/workers-types" />';

type BundleOutput =
  | {
      fileName: string;
      type: 'asset';
      source?: string | Uint8Array;
    }
  | {
      fileName: string;
      type: 'chunk';
      code?: string;
    };

function injectWorkersTypesReferencePlugin() {
  return {
    name: 'void:inject-workers-types-reference',
    // tsdown's declaration emit currently drops source-level triple-slash references.
    // Our public handler types use Cloudflare global types (D1Database, KVNamespace, etc.),
    // so we inject the reference into the emitted .d.mts to keep consumer DX zero-config.
    generateBundle(_options: unknown, bundle: Record<string, BundleOutput>) {
      for (const output of Object.values(bundle)) {
        // Patch declaration entrypoints whose source uses Cloudflare globals.
        const targets = new Set([
          'runtime/handler/index.d.mts',
          'runtime/db/index.d.mts',
          'runtime/env/public.d.mts',
          'runtime/sandbox/index.d.mts',
          'runtime/sandbox/container.d.mts',
          'runtime/live/index.d.mts',
          'runtime/live/server.d.mts',
          'runtime/email/index.d.mts',
          'runtime/email/testing.d.mts',
          'runtime/workflows/index.d.mts',
          'runtime/flags/index.d.mts',
          'runtime/ai-search/index.d.mts',
        ]);
        if (!targets.has(output.fileName)) {
          continue;
        }

        if (output.type === 'asset') {
          const source = String(output.source ?? '');
          if (!source.startsWith(WORKERS_TYPES_REFERENCE)) {
            output.source = `${WORKERS_TYPES_REFERENCE}\n${source}`;
          }
          continue;
        }

        if (output.type === 'chunk') {
          const code = String(output.code ?? '');
          if (!code.startsWith(WORKERS_TYPES_REFERENCE)) {
            output.code = `${WORKERS_TYPES_REFERENCE}\n${code}`;
          }
        }
      }
    },
  };
}

export default defineConfig({
  pack: {
    entry: [
      'src/index.ts',
      'src/config-entry.ts',
      'src/deploy.ts',
      'src/prerender-render.ts',
      'src/database-provider.ts',
      'src/edge.ts',
      'src/runtime/handler/index.ts',
      'src/runtime/handler/response.ts',
      'src/runtime/app-call/apps.ts',
      'src/runtime/routing/index.ts',
      'src/runtime/routing/node-files.ts',
      'src/runtime/csp/middleware.ts',
      'src/runtime/handler/validator.ts',
      'src/routes-stub.ts',
      'src/runtime/client/index.ts',
      'src/runtime/client/react.ts',
      'src/runtime/client/vue.ts',
      'src/runtime/client/svelte.ts',
      'src/runtime/client/solid.ts',
      'src/runtime/client/fetch.ts',
      'src/runtime/client/fetch-server.ts',
      'src/runtime/client/fetch-stream.ts',
      'src/runtime/routing/route-url.ts',
      'src/runtime/sse/index.ts',
      'src/runtime/sse/client.ts',
      'src/runtime/live/index.ts',
      'src/runtime/live/client.ts',
      'src/runtime/auth/index.ts',
      'src/runtime/auth/client.ts',
      'src/runtime/auth/cloudflare-access.ts',
      'src/runtime/ws/index.ts',
      'src/runtime/ws/room.ts',
      'src/runtime/auth/client-react.ts',
      'src/runtime/auth/client-vue.ts',
      'src/runtime/auth/client-svelte.ts',
      'src/runtime/auth/client-solid.ts',
      'src/runtime/auth/better-auth-d1.ts',
      'src/runtime/auth/better-auth-postgres.ts',
      'src/runtime/auth/better-auth-mysql.ts',
      'src/runtime/env/runtime.ts',
      'src/runtime/env/public.ts',
      'src/runtime/env/public-client.ts',
      'src/runtime/db/index.ts',
      'src/runtime/db/session.ts',
      'src/runtime/db/postgres.ts',
      'src/runtime/db/mysql.ts',
      'src/runtime/durable/index.ts',
      'src/runtime/workflows/index.ts',
      'src/runtime/workflows/entry.ts',
      'src/runtime/db/seed.ts',
      'src/runtime/db/validators/drizzle-zod.ts',
      'src/runtime/db/validators/drizzle-valibot.ts',
      'src/runtime/db/validators/drizzle-arktype.ts',
      'src/runtime/db/schema/d1.ts',
      'src/runtime/db/schema/postgres.ts',
      'src/runtime/db/schema/mysql.ts',
      'src/runtime/kv/index.ts',
      'src/runtime/queues/index.ts',
      'src/runtime/storage/index.ts',
      'src/runtime/isr/index.ts',
      'src/runtime/log/index.ts',
      'src/runtime/ai/index.ts',
      'src/runtime/ai-search/index.ts',
      'src/runtime/ai-search/local-worker.ts',
      'src/runtime/limits/index.ts',
      'src/runtime/email/index.ts',
      'src/runtime/email/protocol.ts',
      'src/runtime/html.ts',
      'src/runtime/jsx/index.ts',
      'src/runtime/jsx/jsx-runtime.ts',
      'src/runtime/jsx/jsx-dev-runtime.ts',
      'src/runtime/image/index.ts',
      'src/runtime/flags/index.ts',
      'src/runtime/email/testing.ts',
      'src/testing/index.ts',
      'src/runtime/sandbox/index.ts',
      'src/runtime/sandbox/container.ts',
      'src/runtime/remote/index.ts',
      'src/runtime/remote/binding-handler.ts',
      'src/runtime/routing/void-header-boundary.ts',
      'src/runtime/db/migrations/d1-handler.ts',
      'src/runtime/db/migrations/postgres-handler.ts',
      'src/runtime/db/migrations/mysql-handler.ts',
      'src/runtime/ws/server.ts',
      'src/runtime/live/server.ts',
      'src/sveltekit.ts',
      'src/nitro.ts',
      'src/pages/index.ts',
      'src/pages/protocol.ts',
      // Imported by the server build's rewritten `import()` calls, so it stays small.
      'src/pages/render-imports.ts',
      'src/pages/head.ts',
      'src/pages/prefetch.ts',
      'src/pages/client.ts',
      'src/pages/server.ts',
      'src/pages/islands-plugin.ts',
      'src/cli/cli.ts',
      'src/drizzle/d1-push-config.ts',
      // Loads the schema's triggers in a child, as drizzle-kit loads its tables.
      'src/drizzle/sqlite-trigger-probe.ts',
      // Runs `db execute --json` and `deploy --json` with stdout kept for the result.
      'src/cli/json-command-process.ts',
      // Stable entry that deploy spawns as an isolated child.
      'src/cli/env-schema-probe.ts',
    ],
    format: 'esm',
    dts: true,
    clean: true,
    plugins: [
      {
        name: 'void:raw-assets',
        load: {
          filter: { id: /\.(?:css|html|js)\?raw$/ },
          handler(id) {
            const file = id.slice(0, -'?raw'.length);
            this.addWatchFile(file);
            return `export default ${JSON.stringify(readFileSync(file, 'utf8'))};`;
          },
        },
      },
      injectWorkersTypesReferencePlugin(),
    ],
    deps: {
      resolveDepSubpath: true,
      neverBundle: [
        // This module is augmented by users, keep it as external so tsdown does not rewrite it.
        'void/routes',
        'vite',
        '@cloudflare/vite-plugin',
        'better-sqlite3',
        'cloudflare:workers',
        'cloudflare:email',
        '@void/vue',
        '@void/react',
        '@void/svelte',
        '@void/solid',
        '@napi-rs/keyring',
        '@cloudflare/sandbox',
        '@cloudflare/containers',
      ],
      // Ship the standalone @cloudflare/autoconfig converter without the project migration CLI
      // and its dependencies.
      // Import only vite-plus/package.json to embed the tested starter toolchain.
      // Import only @astrojs/cloudflare/package.json to embed the tested Astro adapter release.
      // Import only wrangler/package.json to embed the tested Wrangler release for Nuxt apps.
      // Bundle dependency-free ci-info so the CLI interactivity gate (isWranglerNonInteractiveOrCI)
      // adds no runtime dependency.
      onlyBundle: [...packageJson.inlinedDependencies, ...packageJson.manifestOnlyDependencies],
    },
  },
});
