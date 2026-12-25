import { defineConfig } from 'void/config';

export default defineConfig({
  apps: { workshop: { project: 'workshop' } },
  // Only the loop calls back.
  callers: { workshop: 'workshop' },
});
