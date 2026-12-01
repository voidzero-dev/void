import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { toSlash } from 'pathslash';
import { afterEach, describe, expect, it } from 'vite-plus/test';
import { planWorkflowAdditions } from '../../src/workflows/config.ts';
import { assertNoWorkflowsForPlatform } from '../../src/workflows/platform.ts';
import {
  cloudflareWorkflowName,
  deriveWorkflowResourceIdentity,
  scanWorkflowModules,
} from '../../src/workflows/scan.ts';

const roots: Array<string> = [];
const definition = `import { defineWorkflow } from 'void/workflows';
export default defineWorkflow({ async run() {} });`;

function createRoot(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'void-workflow-scan-'));
  roots.push(root);
  mkdirSync(join(root, 'workflows'));
  for (const [filename, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, 'workflows', filename)), { recursive: true });
    writeFileSync(join(root, 'workflows', filename), source);
  }
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('scanWorkflowModules', () => {
  it.each([
    definition.replace('run() {}', 'run() { return ); }'),
    `const broken = );\n${definition}`,
  ])('reports a syntax error instead of dropping a Workflow', (source) => {
    const root = createRoot({ 'notify.ts': source });
    expect(() => scanWorkflowModules(root)).toThrow(/notify\.ts[\s\S]*Unexpected token/i);
  });

  it('ignores ordinary modules in the workflows directory', () => {
    const root = createRoot({
      'maintenance.ts': 'export default { run() {} }',
      'unfinished.ts': 'export default { run() { return ); } }',
      'unrelated.ts': 'const defineWorkflow = (value) => value; export default defineWorkflow({});',
    });

    expect(scanWorkflowModules(root)).toEqual([]);
    expect(() => assertNoWorkflowsForPlatform(root)).not.toThrow();
  });

  it('ignores definitions in installed packages', () => {
    const root = createRoot({ 'team/node_modules/mailer/send.js': definition });
    expect(scanWorkflowModules(root)).toEqual([]);
    expect(() => assertNoWorkflowsForPlatform(root)).not.toThrow();
  });

  it('resolves a specialized TypeScript helper alias', () => {
    const root = createRoot({
      'digest.ts': `import { defineWorkflow } from 'void/workflows';
const defineDigest = defineWorkflow<{ id: string }>;
export default defineDigest({ name: 'daily', async run() {} });`,
    });
    expect(scanWorkflowModules(root)).toMatchObject([{ bindingName: 'WORKFLOW_DAILY' }]);
  });

  it('discovers helpers through local aliases of an imported Workflow namespace', () => {
    const root = createRoot({
      'digest.ts': `import * as Workflows from 'void/workflows';
const api = Workflows;
const { defineWorkflow: job } = api;
export default job({ name: 'daily', async run() {} });`,
      'report.ts': `import * as Workflows from 'void/workflows';
const api = Workflows;
export default api.defineWorkflowEntrypoint({ name: 'monthly', class: Report });`,
      'ordinary.ts': `import * as Workflows from './_helpers';
const { defineWorkflow: job } = Workflows;
export default job({});`,
    });
    expect(scanWorkflowModules(root)).toMatchObject([
      { relativePath: 'digest.ts', definition: 'defineWorkflow', bindingName: 'WORKFLOW_DAILY' },
      {
        relativePath: 'report.ts',
        definition: 'defineWorkflowEntrypoint',
        bindingName: 'WORKFLOW_MONTHLY',
      },
    ]);
  });

  it('returns nothing without a workflows directory', () => {
    const root = mkdtempSync(join(tmpdir(), 'void-workflow-scan-'));
    roots.push(root);
    expect(scanWorkflowModules(root)).toEqual([]);
    expect(() => assertNoWorkflowsForPlatform(root)).not.toThrow();
  });

  it('reports CommonJS Workflow definitions and leaves ordinary CommonJS helpers alone', () => {
    const root = createRoot({
      'tools.cjs':
        "const { defineWorkflow } = require('void/workflows'); module.exports = { defineWorkflow };",
    });
    expect(scanWorkflowModules(root)).toEqual([]);
    writeFileSync(
      join(root, 'workflows', 'job.cjs'),
      `const { defineWorkflow } = require('void/workflows');
module.exports = defineWorkflow({ async run() {} });`,
    );
    expect(() => scanWorkflowModules(root)).toThrow(/job\.cjs.*\.mjs/);
    writeFileSync(
      join(root, 'workflows', 'job.cjs'),
      "module.exports = require('void/workflows')['defineWorkflow']({ async run() {} });",
    );
    expect(() => scanWorkflowModules(root)).toThrow(/job\.cjs.*\.mjs/);
  });

  it('derives binding, class, and resource names from filenames', () => {
    const root = createRoot({ 'send-welcome.ts': definition, 'types.d.ts': '' });
    expect(scanWorkflowModules(root)).toEqual([
      {
        filePath: toSlash(join(root, 'workflows', 'send-welcome.ts')),
        relativePath: 'send-welcome.ts',
        definition: 'defineWorkflow',
        bindingName: 'WORKFLOW_SEND_WELCOME',
        className: 'SendWelcomeWorkflow',
        resourceName: 'send-welcome',
      },
    ]);
  });

  it.each(['tsx', 'jsx'])('discovers JSX Workflow definitions in .%s files', (extension) => {
    const root = createRoot({
      ['mail/welcome.' + extension]: definition.replace(
        'run() {}',
        'run() { return <p>Hello</p>; }',
      ),
    });
    expect(scanWorkflowModules(root)).toMatchObject([
      {
        bindingName: 'WORKFLOW_MAIL_WELCOME',
        className: 'MailWelcomeWorkflow',
        resourceName: 'mail-welcome',
      },
    ]);
  });

  it('joins nested directories into the name, as queues do', () => {
    const root = createRoot({ 'order/notifications.ts': definition });
    expect(scanWorkflowModules(root)).toEqual([
      {
        filePath: toSlash(join(root, 'workflows', 'order', 'notifications.ts')),
        relativePath: 'order/notifications.ts',
        definition: 'defineWorkflow',
        bindingName: 'WORKFLOW_ORDER_NOTIFICATIONS',
        className: 'OrderNotificationsWorkflow',
        resourceName: 'order-notifications',
      },
    ]);
  });

  it('discovers local value exports aliased to default', () => {
    const source = `import { defineWorkflow } from 'void/workflows';
const Job = defineWorkflow({ name: 'daily', async run() {} });`;
    const root = createRoot({
      'digest.ts': `${source}\nexport { Job, Job as default };`,
      'types.ts': "export { type Job as default } from './digest';",
      'other.ts': "export { Job as default } from './digest';",
    });
    expect(scanWorkflowModules(root).map(({ relativePath, name }) => [relativePath, name])).toEqual(
      [['digest.ts', 'daily']],
    );
  });

  it.each([
    "import { defineWorkflow as job } from 'void/workflows'; export const Nightly = job({ async run() {} });",
    "import * as wf from 'void/workflows'; const Nightly = wf.defineWorkflowEntrypoint({ class: Job }); export default {};",
  ])('reports a Workflow definition missing its default export', (source) => {
    const root = createRoot({ 'nested/nightly.ts': source });
    expect(() => scanWorkflowModules(root)).toThrow(/nightly\.ts.*default.export/i);
  });

  it('ignores files and directories starting with an underscore', () => {
    const root = createRoot({
      'welcome.ts': definition,
      '_steps.ts': definition,
      '_lib/email.ts': definition,
      'order/_shared.ts': definition,
      'order/ordinary.ts': 'export const total = 0;',
    });
    expect(scanWorkflowModules(root).map((module) => module.relativePath)).toEqual(['welcome.ts']);
  });

  it('rejects a nested path and a file that produce the same name', () => {
    const root = createRoot({
      'order/notifications.ts': definition,
      'order-notifications.ts': definition,
    });
    expect(() => scanWorkflowModules(root)).toThrow('duplicate generated name');
  });

  it('reads a static name through aliased imports without evaluating the module', () => {
    const root = createRoot({
      'renamed.ts': `import { defineWorkflowEntrypoint as workflow } from 'void/workflows';
        const name = 'nightly-import';
        export default workflow({ name, class: Importer });`,
    });
    expect(scanWorkflowModules(root)[0]).toMatchObject({
      name: 'nightly-import',
      ...deriveWorkflowResourceIdentity('nightly-import'),
    });
  });

  it('rejects files that normalize to the same generated names', () => {
    const root = createRoot({
      'send-welcome.ts': definition,
      'send_welcome.ts': definition,
    });
    expect(() => scanWorkflowModules(root)).toThrow('duplicate generated name');
  });

  it('rejects Void platform deploys while workflows exist', () => {
    const root = createRoot({ 'welcome.ts': definition });
    expect(() => assertNoWorkflowsForPlatform(root)).toThrow('void deploy --platform cloudflare');
  });
});

describe('Cloudflare Workflow names', () => {
  it('prefixes the account-scoped name with the Worker name', () => {
    expect(cloudflareWorkflowName('welcome', 'My_App')).toBe('My_App_welcome');
    expect(cloudflareWorkflowName('eu-charge', 'billing')).not.toBe(
      cloudflareWorkflowName('charge', 'billing-eu'),
    );
    expect(cloudflareWorkflowName('welcome')).toBe('welcome');
    expect(cloudflareWorkflowName('w'.repeat(60), 'app')).toHaveLength(64);
  });

  it('rejects an overlong generated name and accepts an explicit provider name', () => {
    const modules = [
      deriveWorkflowResourceIdentity('welcome'),
      deriveWorkflowResourceIdentity('reporting'),
    ];
    const worker = 'w'.repeat(63);
    expect(() => planWorkflowAdditions([], modules, worker)).toThrow(
      /64 characters.*cloudflare\.workflows/,
    );
    expect(
      planWorkflowAdditions(
        modules.map((module) => ({
          binding: module.bindingName,
          class_name: module.className,
          name: module.resourceName,
        })),
        modules,
        worker,
      ),
    ).toEqual([]);
  });

  it('adds only unconfigured modules and keeps an authored entry for the same class', () => {
    const modules = [
      deriveWorkflowResourceIdentity('welcome'),
      deriveWorkflowResourceIdentity('import'),
    ];
    const authored = {
      name: 'pinned-welcome',
      binding: 'WORKFLOW_WELCOME',
      class_name: 'WelcomeWorkflow',
    };
    expect(planWorkflowAdditions([authored], modules, 'app')).toEqual([
      { name: 'app_import', binding: 'WORKFLOW_IMPORT', class_name: 'ImportWorkflow' },
    ]);
    expect(planWorkflowAdditions([{ ...authored, script_name: 'app' }], modules, 'app')).toEqual([
      { name: 'app_import', binding: 'WORKFLOW_IMPORT', class_name: 'ImportWorkflow' },
    ]);
    expect(planWorkflowAdditions([], [], 'app')).toEqual([]);
  });

  it('rejects a binding retargeted to another class or Worker, and a taken name', () => {
    const modules = [deriveWorkflowResourceIdentity('welcome')];
    expect(() =>
      planWorkflowAdditions(
        [{ name: 'x', binding: 'WORKFLOW_WELCOME', class_name: 'Other' }],
        modules,
        'app',
      ),
    ).toThrow("binding 'WORKFLOW_WELCOME' is already configured");
    expect(() =>
      planWorkflowAdditions(
        [
          {
            name: 'x',
            binding: 'WORKFLOW_WELCOME',
            class_name: 'WelcomeWorkflow',
            script_name: 'other-worker',
          },
        ],
        modules,
        'app',
      ),
    ).toThrow("binding 'WORKFLOW_WELCOME' is already configured");
    expect(() =>
      planWorkflowAdditions(
        [{ name: 'app_welcome', binding: 'MINE', class_name: 'Mine' }],
        modules,
        'app',
      ),
    ).toThrow("Workflow name 'app_welcome' is already configured for binding 'MINE'");
  });
});
