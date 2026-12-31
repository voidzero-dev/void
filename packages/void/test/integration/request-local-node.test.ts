/** Request functions of the built package in a Node.js script or test that runs no app. */
import { spawnSync } from 'node:child_process';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vite-plus/test';
import { createPackageFixtureDir } from '../../../../test/integration-helpers.ts';

const outsideRequest =
  'waitUntil() ran outside a request. Call it inside a handler. At the top of a file, start the promise without waitUntil(). Void begins one for an HTTP request, cron run, queue batch, email, WebSocket route event, Durable State call or workflow step. In tests, call it inside testEnv.run().';

const script = `
const { beginRequest, requestLocal, waitUntil } = await import('void');
const greeting = requestLocal(() => 'hello');
const attempt = (fn) => { try { return fn(); } catch (error) { return error.message; } };
const alone = attempt(() => beginRequest(() => greeting.get()));
const background = attempt(() => waitUntil(Promise.resolve()));
const { drizzle } = await import('drizzle-orm/sqlite-proxy');
let inserts = 0;
const insert = drizzle(async () => ({ rows: [[++inserts]] })).run('insert into posts default values');
const refused = attempt(() => waitUntil(insert));
await new Promise((resolve) => setTimeout(resolve, 10));
const insertsBeforeRetry = inserts;
await insert;
const { createTestEnv } = await import('void/testing');
const testEnv = await createTestEnv();
const inTest = await testEnv.run(() => beginRequest(() => greeting.get()));
await testEnv.dispose();
console.log(JSON.stringify({ alone, background, refused, insertsBeforeRetry, inserts, inTest }));
`;

it("says that beginRequest() needs Void's server runtime, and works in testEnv.run()", async () => {
  const dir = await createPackageFixtureDir(
    join(import.meta.dirname, '../..'),
    'request-local-node-',
  );
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'script.mjs');
  await writeFile(file, script);
  const { status, stdout, stderr } = spawnSync(process.execPath, [file], {
    encoding: 'utf8',
    timeout: 20_000,
  });
  expect(status, stderr).toBe(0);
  expect(JSON.parse(stdout)).toEqual({
    alone:
      "beginRequest() needs Void's server runtime, which isn't loaded here. A Worker with its own entry needs the nodejs_als or nodejs_compat flag. In tests, call it inside testEnv.run(). If a dependency calls it, the app may need a newer version of void.",
    background: outsideRequest,
    // A query runs once it's awaited. One that `waitUntil()` turned down hasn't run, so a caller that
    // awaits it instead inserts one row.
    refused: outsideRequest,
    insertsBeforeRetry: 0,
    inserts: 1,
    inTest: 'hello',
  });
});
