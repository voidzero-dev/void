import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'pathslash';
import type { ManifestChunk } from 'vite';
import { writeFileAtomic } from './atomic-write.ts';

type WorkerChunk = ManifestChunk & { voidWorkerReadiness?: string };

// The same metadata can accompany a different Worker after a partial rebuild.
function workerEntry(directory: string, name: string) {
  const path = join(directory, '.vite', 'manifest.json');
  try {
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, WorkerChunk>;
    const chunk = Object.values(manifest).find((entry) => entry?.isEntry && entry.file === name);
    if (chunk) {
      return { path, manifest, chunk };
    }
  } catch {
    // Prebuilt or custom Workers can omit Vite metadata.
  }
  return undefined;
}

export function recordWorkerReadiness(directory: string, name: string): void {
  const entry = workerEntry(directory, name);
  if (entry) {
    entry.chunk.voidWorkerReadiness = createHash('sha256')
      .update(readFileSync(join(directory, name)))
      .digest('hex');
    writeFileAtomic(entry.path, JSON.stringify(entry.manifest, null, 2));
  }
}

export function hasWorkerReadiness(
  directory: string,
  name: string,
  modules: Map<string, Buffer>,
): boolean {
  const digest = workerEntry(directory, name)?.chunk.voidWorkerReadiness;
  const bytes = modules.get(name);
  return Boolean(digest && bytes && digest === createHash('sha256').update(bytes).digest('hex'));
}
