import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// A release candidate can require a platform newer than the one hosting the site.
const vp = fileURLToPath(new URL('../node_modules/vite-plus/bin/vp', import.meta.url));
const result = spawnSync(
  process.execPath,
  [vp, 'dlx', '--', 'void@1.20.0', ...process.argv.slice(2)],
  { stdio: 'inherit' },
);
if (result.error) {
  throw result.error;
}
process.exitCode = result.status ?? 1;
