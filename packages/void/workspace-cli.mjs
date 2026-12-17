#!/usr/bin/env node
// The hosted build agent runs the source manifest's bin for connect and deploy.
// publishConfig.bin keeps this repository-only entry out of installed projects.
if (
  process.env.CI &&
  process.env.VOID_CLI_VERSION &&
  process.env.VOID_API_URL &&
  process.env.VOID_PROJECT &&
  ['connect', 'deploy'].includes(process.argv[2])
) {
  await import('../../scripts/docs-cli.mjs');
} else {
  await import('./dist/cli/cli.mjs');
}
