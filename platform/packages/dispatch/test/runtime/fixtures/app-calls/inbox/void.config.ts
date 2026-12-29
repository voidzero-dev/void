import { defineConfig } from 'void/config';

// The callee. The harness resolves these slugs to project IDs, as the API does at deploy, and
// writes them into the routing entry as `appCallers`.
export default defineConfig({
  callers: { dashboard: 'dashboard', other: 'other' },
  // Only the nesting probe calls back into the dashboard.
  apps: { dashboard: { project: 'dashboard' } },
});
