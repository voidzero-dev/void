import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished } from 'vite-plus/test';
import { planWorkflows } from '../../src/workflows/config.ts';
import { assertNoWorkflowsForPlatform } from '../../src/workflows/platform.ts';
import {
  cloudflareWorkflowName,
  deriveWorkflowResourceIdentity,
  scanWorkflowModules,
} from '../../src/workflows/scan.ts';

const imports = "import { defineWorkflow } from 'void/workflows';";
const definition = imports + '\nexport default defineWorkflow({ async run() {} });';

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'void-workflows-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) {
    const file = join(root, 'workflows', name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  }
  return root;
}

it('discovers nested JSX definitions and skips private paths, declarations and dependencies', () => {
  const jsx = definition.replace('run() {}', 'run() { return <p>Hello</p>; }');
  const root = project({
    'mail/welcome.tsx': jsx,
    'digest.jsx': jsx,
    '_private/job.ts': definition,
    'mail/_helper.ts': definition,
    'mail/node_modules/pkg/job.js': definition,
    'job.d.ts': definition,
  });
  expect(scanWorkflowModules(root)).toMatchObject([
    { relativePath: 'digest.jsx', bindingName: 'WORKFLOW_DIGEST' },
    {
      relativePath: 'mail/welcome.tsx',
      bindingName: 'WORKFLOW_MAIL_WELCOME',
      resourceName: 'mail-welcome',
      className: 'MailWelcomeWorkflow',
    },
  ]);
  expect(() => assertNoWorkflowsForPlatform(root)).toThrow('void deploy --platform cloudflare');
});

it('ignores unrelated modules, re-exports and local functions with the same name', () => {
  const root = project({
    'ordinary.ts': 'const defineWorkflow = (x) => x; export default defineWorkflow({});',
    'unfinished.ts': 'export default { run() { return ); } }',
    'barrel.ts': "export { default } from './private';",
    'types.ts': "export { type Job as default } from './private';",
    'helpers.cjs': "module.exports = { defineWorkflow: require('void/workflows').defineWorkflow };",
    'other.ts':
      "import * as wf from './_helpers'; const { defineWorkflow: job } = wf; export default job({});",
  });
  expect(scanWorkflowModules(root)).toEqual([]);
  expect(() => assertNoWorkflowsForPlatform(root)).not.toThrow();
});

it('reads local value aliases and pinned names without evaluating user code', () => {
  const root = project({
    'digest.ts': `${imports}
      const job = defineWorkflow<{ id: string }>;
      const Digest = job({ name: 'daily', async run() {} });
      export { Digest as default };`,
    'report.ts': `import * as workflows from 'void/workflows';
      const ns = workflows;
      const { defineWorkflowEntrypoint: job } = ns;
      const name = 'monthly';
      export default job({ name, class: Report });`,
    'status.ts': `import * as workflows from 'void/workflows';
      const ns = workflows;
      export default ns.defineWorkflow({ async run() {} });`,
  });
  expect(scanWorkflowModules(root)).toMatchObject([
    { bindingName: 'WORKFLOW_DAILY', name: 'daily' },
    { bindingName: 'WORKFLOW_MONTHLY', definition: 'defineWorkflowEntrypoint', name: 'monthly' },
    { bindingName: 'WORKFLOW_STATUS' },
  ]);
});

it.each([
  [definition.replace('run() {}', 'run() { return ); }'), /Unexpected token/],
  ['const broken = );\n' + definition, /Unexpected token/],
  [imports + '\nexport const Job = defineWorkflow({});', /must default-export/],
  [
    "const { defineWorkflow } = require('void/workflows'); module.exports = defineWorkflow({});",
    /Use an ES module/,
  ],
  ["module.exports = require('void/workflows')['defineWorkflow']({});", /Use an ES module/],
] as const)('reports invalid Workflow definitions', (source, error) => {
  expect(() => scanWorkflowModules(project({ 'job.ts': source }))).toThrow(error);
});

it('rejects colliding generated names across directories', () => {
  const root = project({ 'order/notify.ts': definition, 'order_notify.ts': definition });
  expect(() => scanWorkflowModules(root)).toThrow('duplicate generated name');
});

it('keeps Worker and resource boundaries distinct and honors pinned names at the length limit', () => {
  expect(cloudflareWorkflowName('eu-charge', 'billing')).not.toBe(
    cloudflareWorkflowName('charge', 'billing-eu'),
  );
  expect(cloudflareWorkflowName('w'.repeat(60), 'app')).toHaveLength(64);
  const worker = 'w'.repeat(63);
  const workflow = deriveWorkflowResourceIdentity('welcome');
  const pinned = {
    name: 'short',
    binding: workflow.bindingName,
    class_name: workflow.className,
    script_name: worker,
  };
  expect(() => planWorkflows({}, [workflow], worker)).toThrow(
    /64 characters.*cloudflare\.workflows/,
  );
  expect(planWorkflows({ workflows: [pinned] }, [workflow], worker).additions).toEqual([]);
});

it('rejects authored Workflow binding and provider-name collisions', () => {
  const workflow = deriveWorkflowResourceIdentity('welcome');
  const entry = {
    name: 'app_welcome',
    binding: workflow.bindingName,
    class_name: workflow.className,
  };
  for (const conflict of [
    { class_name: 'Other' },
    { script_name: 'another-worker' },
    { binding: 'OTHER' },
  ]) {
    expect(() =>
      planWorkflows({ workflows: [{ ...entry, ...conflict }] }, [workflow], 'app'),
    ).toThrow(/already configured/);
  }
});
