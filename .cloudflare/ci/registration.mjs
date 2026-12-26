// Print request bodies for review. This script makes no API calls.
import config from './wrangler.json' with { type: 'json' };

const [workflow] = config.workflows;
const [binding] = config.unsafe.bindings;
const repository = binding.repo;
const targets = [{ type: 'workflow', script_name: config.name, workflow_name: workflow.name }];

export const registration = {
  workflow: { script_name: config.name, class_name: workflow.class_name, type: 'ci' },
  grant: {
    script_tag: process.env.SCRIPT_TAG || '<SCRIPT_TAG>',
    script_name: config.name,
    repository,
    scopes: [...binding.scopes, 'webhooks:read'],
  },
  triggers: [
    { type: 'github.repo.push', filter: { repository, branch: 'main' }, targets },
    ...['opened', 'synchronize', 'reopened'].map((action) => ({
      type: `github.repo.pull_request.${action}`,
      filter: { repository },
      targets,
    })),
  ],
};

if (import.meta.main) {
  console.log(JSON.stringify(registration, null, 2));
}
