import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'pathslash';
import type { ManifestChunk } from 'vite';
import { writeFileAtomic } from './atomic-write.ts';

const READINESS_FILE = 'void-worker-readiness.json';

type ReadinessRecord = { file: string; sha256: string };

export function recordWorkerReadiness(directory: string, name: string): void {
  const metadataDir = join(directory, '.vite');
  mkdirSync(metadataDir, { recursive: true });
  const record: ReadinessRecord = {
    file: name,
    sha256: createHash('sha256')
      .update(readFileSync(join(directory, name)))
      .digest('hex'),
  };
  writeFileAtomic(join(metadataDir, READINESS_FILE), JSON.stringify(record));
}

function readWorkerDigest(directory: string, name: string): string | undefined {
  const metadataDir = join(directory, '.vite');
  try {
    const record = JSON.parse(
      readFileSync(join(metadataDir, READINESS_FILE), 'utf8'),
    ) as ReadinessRecord;
    return record.file === name ? record.sha256 : undefined;
  } catch {
    // Earlier builds stored the digest on the Vite manifest entry.
  }
  try {
    const manifest = JSON.parse(readFileSync(join(metadataDir, 'manifest.json'), 'utf8')) as Record<
      string,
      ManifestChunk & { voidWorkerReadiness?: string }
    >;
    return Object.values(manifest).find((entry) => entry?.isEntry && entry.file === name)
      ?.voidWorkerReadiness;
  } catch {
    return undefined;
  }
}

export function hasWorkerReadiness(
  directory: string,
  name: string,
  modules: Map<string, Buffer>,
): boolean {
  const digest = readWorkerDigest(directory, name);
  const bytes = modules.get(name);
  // A partial rebuild may leave metadata for a different entry.
  return Boolean(digest && bytes && digest === createHash('sha256').update(bytes).digest('hex'));
}
