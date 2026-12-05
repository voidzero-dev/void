import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it } from 'vite-plus/test';
import {
  createIsolatedPlayground,
  killChild,
  spawnFixtureServer,
  startServer,
} from '../../../../test/integration-helpers.ts';
import type { StartedServer } from '../../../../test/integration-helpers.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const WARNING = `A build for target: 'workerd' will fail:`;

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

/** Runs `vp dev` in a copy of playground/workerd-app, changed by `change`. */
async function withDevServer(
  change: (root: string) => void,
  check: (server: StartedServer) => Promise<void>,
): Promise<void> {
  const playground = createIsolatedPlayground(ROOT, 'playground/workerd-app');
  let server: StartedServer | undefined;
  try {
    change(playground.root);
    server = await startServer((port) => spawnFixtureServer(playground.root, 'dev', port), 60_000);
    await check(server);
  } finally {
    if (server) {
      await killChild(server.child);
    }
    playground.cleanup();
  }
}

/** A route that sends email, which the target does not support, as the file `path`. */
function writeMailRoute(root: string, path: string): void {
  write(
    root,
    path,
    "import { defineHandler } from 'void';\nimport { sendEmail } from 'void/email';\n\nexport const POST = defineHandler(async () => {\n  await sendEmail({ to: 'a@example.com', from: 'b@example.com', subject: 'Hi', text: 'Hi' });\n  return { sent: true };\n});\n",
  );
}

/**
 * Gives the app a bucket binding of its own for the bucket that Void adds for `void/storage`,
 * and leaves the routes that use `void/storage` to one environment: `dev` or `prod`. A build
 * fails when both bindings are in its Worker config, since workerd would give each data of its own.
 */
function shareStorageBucket(root: string, environment: 'dev' | 'prod', settings = ''): void {
  write(
    root,
    'void.config.ts',
    `import { defineConfig } from 'void/config';\n\nexport default defineConfig({\n  target: 'workerd',\n  worker: { compatibility_date: '2026-03-24'${settings} },\n  cloudflare: { r2_buckets: [{ binding: 'ARCHIVE', bucket_name: 'default' }] },\n});\n`,
  );
  for (const route of ['[key]', 'index']) {
    renameSync(
      join(root, `routes/api/files/${route}.ts`),
      join(root, `routes/api/files/${route}.${environment}.ts`),
    );
  }
}

async function expectHealthy(server: StartedServer): Promise<void> {
  const health = await fetch(`${server.base}/api/health`);
  expect(health.status).toBe(200);
  expect(await health.json()).toEqual({ status: 'ok', app: 'workerd-app' });
}

describe('vp dev with target workerd', () => {
  it('starts a supported app, with its cron job, queue and Workflow, without a warning', async () => {
    await withDevServer(
      (root) => {
        // Only the dev server reads this route. A build leaves it out, so it is no reason for a
        // build to fail.
        writeMailRoute(root, 'routes/api/mail.dev.ts');
        // Nor is the bucket that Void adds for routes of the dev server alone, next to a
        // binding of the app for the same bucket: a build has only the binding of the app.
        shareStorageBucket(root, 'dev');
      },
      async (server) => {
        await expectHealthy(server);
        // The warning comes shortly after Vite prints its URL.
        await delay(1000);
        expect(server.output()).not.toContain(WARNING);
      },
    );
  });

  it('warns that the build will fail for a database, a CPU limit, a route and a binding of a build only and an output directory, and keeps serving', async () => {
    await withDevServer(
      (root) => {
        write(
          root,
          'db/schema.ts',
          "import { integer, sqliteTable, text } from 'void/schema-d1';\n\nexport const notes = sqliteTable('notes', {\n  id: integer('id').primaryKey({ autoIncrement: true }),\n  body: text('body').notNull(),\n});\n",
        );
        write(
          root,
          'routes/api/notes.ts',
          "import { notes } from '@schema';\nimport { defineHandler } from 'void';\nimport { db } from 'void/db';\n\nexport const GET = defineHandler(async () => db.select().from(notes));\n",
        );
        // The dev server does not read the routes that use `void/storage`, and a build does:
        // only a build has the bucket that Void adds for them, which the app binds as well.
        shareStorageBucket(root, 'prod', ', limits: { cpu_ms: 50 }');
        // The dev server does not read this route, and a build does.
        writeMailRoute(root, 'routes/api/mail.prod.ts');
        // Vite would empty this directory for the client build, with the data of the app.
        write(
          root,
          'vite.config.ts',
          "import { voidReact } from '@void/react/plugin';\nimport { defineConfig } from 'vite-plus';\nimport { voidPlugin } from 'void';\n\nexport default defineConfig({\n  plugins: [voidPlugin(), voidReact()],\n  environments: { client: { build: { rolldownOptions: { output: { dir: '.void/workerd' } } } } },\n});\n",
        );
      },
      async (server) => {
        const deadline = Date.now() + 10_000;
        while (!server.output().includes(WARNING) && Date.now() < deadline) {
          await delay(100);
        }
        const printed = server.output();
        // The sentences of the build's errors: the database from the app, the CPU limit from
        // the Worker config. The D1 binding that Void adds for the database is no reason of its own.
        expect(printed).toContain(WARNING);
        expect(printed).toContain(
          `• db: void/db and db/ require target: "cloudflare". They are not available with target: 'workerd'.`,
        );
        expect(printed).toContain(
          `• email: void/email requires target: "cloudflare". It is not available with target: 'workerd'.`,
        );
        expect(printed).toContain(
          `• workerd: the Worker config field "limits" requires target: "cloudflare". It is not available with target: 'workerd'.`,
        );
        expect(printed).toContain(
          `• storage: target: 'workerd' cannot give the bindings "STORAGE" and "ARCHIVE" the one R2 bucket that they share ("default").`,
        );
        expect(printed).toContain(
          `• output: target: 'workerd' keeps its build and the data of the app in .void/workerd/. The output directory of the "client" environment (".void/workerd") must neither hold that directory nor lie in it. Set another directory as build.rolldownOptions.output.dir or environments.client.build.rolldownOptions.output.dir in the Vite config.`,
        );
        expect(printed).not.toContain('d1_databases');
        expect(printed.split(WARNING)).toHaveLength(2);
        await expectHealthy(server);
      },
    );
  });
});
