import { defineConfig } from 'void/config';

export default defineConfig({
  callers: { 'front-door': 'front-door', other: 'other' },
  // Only the loop calls back.
  apps: { 'front-door': { project: 'front-door' } },
});
