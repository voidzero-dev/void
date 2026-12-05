import { mkdirSync, writeFileSync } from 'node:fs';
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

async function expectHealthy(server: StartedServer): Promise<void> {
  const health = await fetch(`${server.base}/api/health`);
  expect(health.status).toBe(200);
  expect(await health.json()).toEqual({ status: 'ok', app: 'workerd-app' });
}

describe('vp dev with target workerd', () => {
  it('starts a supported app, with its cron job, queue and Workflow, without a warning', async () => {
    await withDevServer(
      () => {},
      async (server) => {
        await expectHealthy(server);
        // The warning comes shortly after Vite prints its URL.
        await delay(1000);
        expect(server.output()).not.toContain(WARNING);
      },
    );
  });

  it('warns that the build will fail for a database and a CPU limit, and keeps serving', async () => {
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
        write(
          root,
          'void.config.ts',
          "import { defineConfig } from 'void/config';\n\nexport default defineConfig({\n  target: 'workerd',\n  worker: { compatibility_date: '2026-03-24', limits: { cpu_ms: 50 } },\n});\n",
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
          `• workerd: the Worker config field "limits" requires target: "cloudflare". It is not available with target: 'workerd'.`,
        );
        expect(printed).not.toContain('d1_databases');
        expect(printed.split(WARNING)).toHaveLength(2);
        await expectHealthy(server);
      },
    );
  });
});
