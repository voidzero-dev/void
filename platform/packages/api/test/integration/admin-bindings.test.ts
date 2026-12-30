import { projectBindingCatalog } from '@void/platform';
import { chromium } from 'playwright';
import { afterAll, beforeAll, expect, test } from 'vite-plus/test';
import { createProject } from '../../src/db.ts';
import { operatorEvents } from '../../src/schema.ts';
import { routeAdminToApp } from './admin-browser.ts';
import { clearTables, createTestUser, setupEnv, teardownEnv } from './helpers.ts';
import type { TestEnv } from './helpers.ts';
import { createInstallationTable } from './security-fixtures.ts';

let env: TestEnv;
beforeAll(async () => {
  env = await setupEnv();
  await createInstallationTable(env);
});
afterAll(teardownEnv);

test('an administrator can enable, grant and revoke a binding with the project and resource selectors', async () => {
  await clearTables(env.db);
  env.PLATFORM_INSTALLATION_ID = 'example';
  env.PLATFORM_BINDING_SERVICE = 'api';
  env.PLATFORM_PROJECT_BINDINGS = JSON.stringify(
    projectBindingCatalog(
      [
        { name: 'repository', service: 'private-service' },
        { name: 'gateway', storeId: 'a'.repeat(32), secretName: 'PRIVATE_KEY' },
      ],
      [],
    ),
  );
  const admin = await createTestUser(env.db, 'admin', 'github', undefined, 'free', 'admin');
  await createProject(env.db, admin.id, 'example-project');
  const origin = 'https://api.example.com';
  const url = origin + '/admin/bindings';
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(4000);
    await page
      .context()
      .addCookies([
        { name: 'admin_token', value: admin.adminJwt, url: origin, httpOnly: true, secure: true },
      ]);
    const errors: Array<string> = [];
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('dialog', (dialog) => void dialog.accept());
    const { redirects } = await routeAdminToApp(page, env, { origin });
    async function submit(label: string, action: string) {
      await Promise.all([
        page.waitForURL(url + '/' + action),
        page.getByRole('button', { name: label, exact: true }).click(),
      ]);
      expect(redirects.at(-1)).toBe('303 /admin/bindings');
      await page.goto(url);
    }
    await page.goto(url);
    await submit('Enable project bindings', 'enable');
    expect(await page.content()).not.toContain('private-service');
    expect(await page.content()).not.toContain('PRIVATE_KEY');
    await page.getByRole('combobox', { name: 'Project', exact: true }).fill('example-pro');
    await page.getByRole('option', { name: /example-project/ }).click();
    await page.getByLabel('Approved resource', { exact: true }).selectOption({ index: 1 });
    await page.getByLabel('Binding name').fill('REPO');
    await submit('Grant access', 'grant');
    await page.getByText('REPO', { exact: true }).waitFor();
    await submit('Revoke', 'revoke');
    await page.getByText('No projects have access.').waitFor();
    expect(errors).toEqual([]);
    const actions = await env.db.select({ action: operatorEvents.action }).from(operatorEvents);
    expect(actions.map((item) => item.action).sort()).toEqual([
      'bindings/enable',
      'bindings/grant',
      'bindings/revoke',
    ]);
  } finally {
    await browser.close();
  }
}, 30_000);
