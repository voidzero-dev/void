import { realpathSync } from 'node:fs';
import MagicString from 'magic-string';
import { join } from 'pathslash';
import { normalizePath } from 'vite';
import type { Plugin } from 'vite';
import { listConventionFiles } from '../shared/convention-files.ts';
import { readCronExport } from './scan.ts';

/** Keep the exported value in the built job in sync with the registered triggers. */
export function cronSchedulePlugin(cronsDir: string): Plugin {
  const jobIds = new Set<string>();
  return {
    name: 'void:cron-schedule',
    enforce: 'pre',
    apply: 'build',
    buildStart() {
      jobIds.clear();
      for (const file of listConventionFiles(cronsDir)) {
        const path = join(cronsDir, file);
        jobIds.add(normalizePath(path));
        jobIds.add(normalizePath(realpathSync.native(path)));
      }
    },
    transform(code, id) {
      if (!jobIds.has(id)) {
        return;
      }
      const edits = new MagicString(code);
      readCronExport(code, id, (call, value) => {
        if (call.start !== undefined && call.end !== undefined) {
          edits.update(call.start, call.end, JSON.stringify(value));
        }
      });
      if (edits.hasChanged()) {
        return { code: edits.toString(), map: edits.generateMap({ hires: true }) };
      }
    },
  };
}
