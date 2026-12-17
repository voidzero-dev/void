import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished } from 'vite-plus/test';
import { managedWorkflowDefinitions, planWorkflows } from '../../src/workflows/config.ts';
import {
  cloudflareWorkflowName,
  deriveWorkflowResourceIdentity,
  scanWorkflowModules,
} from '../../src/workflows/scan.ts';

const imports = "import { defineWorkflow } from 'void/workflows';";
const definition = imports + '\nexport default defineWorkflow({ async run() {} });';

async function project(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'void-workflows-'));
  onTestFinished(async () => await rm(root, { recursive: true, force: true }));
  await Promise.all(
    Object.entries(files).map(async ([name, source]) => {
      const file = join(root, 'workflows', name);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, source);
    }),
  );
  return root;
}

it('discovers nested JSX definitions and skips private paths, declarations and dependencies', async () => {
  const jsx = definition.replace('run() {}', 'run() { return <p>Hello</p>; }');
  const root = await project({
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
});

it('ignores unrelated modules, re-exports and local functions with the same name', async () => {
  const root = await project({
    'ordinary.ts': 'const defineWorkflow = (x) => x; export default defineWorkflow({});',
    'unfinished.ts': 'export default { run() { return ); } }',
    'barrel.ts': "export { default } from './private';",
    'types.ts': "export { type Job as default } from './private';",
    'helpers.cjs': "module.exports = { defineWorkflow: require('void/workflows').defineWorkflow };",
    'other.ts':
      "import * as wf from './_helpers'; const { defineWorkflow: job } = wf; export default job({});",
  });
  expect(scanWorkflowModules(root)).toEqual([]);
});

it('reads local value aliases and pinned names without evaluating user code', async () => {
  const root = await project({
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
] as const)('reports invalid Workflow definitions', async (source, error) => {
  const root = await project({ 'job.ts': source });
  expect(() => scanWorkflowModules(root)).toThrow(error);
});

it('rejects colliding generated names across directories', async () => {
  const root = await project({ 'order/notify.ts': definition, 'order_notify.ts': definition });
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

it('packages configured limits, retention and schedules without delegating account-level names to apps', async () => {
  const root = await project({
    'job.ts':
      "import {defineWorkflow} from 'void/workflows'; export default defineWorkflow({async run(){}});",
  });
  const modules = scanWorkflowModules(root);
  expect(
    managedWorkflowDefinitions(
      {
        workflows: [
          {
            binding: 'WORKFLOW_JOB',
            name: 'provider-name',
            class_name: 'JobWorkflow',
            concurrency: { limit: 2 },
            schedules: '0 1 * * *',
          },
        ],
        exports: {
          JobWorkflow: {
            type: 'workflow',
            name: 'provider-name',
            default_retention: { success_retention: '1 day' },
          },
        },
      },
      modules,
    ),
  ).toEqual([
    {
      bindingName: 'WORKFLOW_JOB',
      className: 'JobWorkflow',
      settings: {
        concurrency: { limit: 2 },
        schedules: [{ cron: '0 1 * * *' }],
        default_retention: { success_retention: '1 day' },
      },
    },
  ]);
  expect(() =>
    managedWorkflowDefinitions(
      {
        workflows: [
          {
            binding: 'WORKFLOW_JOB',
            name: 'foreign',
            class_name: 'JobWorkflow',
            script_name: 'other-project',
          },
        ],
      },
      modules,
    ),
  ).toThrow();
});
