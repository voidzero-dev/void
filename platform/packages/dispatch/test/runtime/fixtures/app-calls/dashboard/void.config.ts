import { defineConfig } from 'void/config';

// The caller. Three inbox projects run the same inbox build with different `appCallUsers`.
export default defineConfig({
  apps: {
    inbox: { project: 'inbox' },
    'inbox-existing': { project: 'inbox-existing' },
    'inbox-create': { project: 'inbox-create' },
  },
  // Only the chain and the nesting probe call back into the dashboard.
  callers: { inbox: 'inbox' },
});
