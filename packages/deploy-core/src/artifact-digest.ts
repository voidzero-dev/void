import type { DeployArtifact } from './artifact.ts';
import { canonicalJson } from './canonical-json.ts';
import { sha256Hex } from './digest.ts';

/** Commit to all executable bytes, asset hashes, bindings, migrations, and routing. */
export function deployArtifactDigest(artifact: DeployArtifact): Promise<string> {
  return sha256Hex(
    canonicalJson({
      manifest: artifact.manifest,
      assetManifest: artifact.assetManifest,
      workerFiles: artifact.workerFiles ?? {},
    }),
  );
}
