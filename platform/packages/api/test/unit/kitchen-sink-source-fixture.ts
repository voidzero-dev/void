import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packageFixturePath } from '../../../../../test/fixture-dir.ts';

/** Transform actual playground source without needing generated playground types. */
export async function kitchenSinkSourceFixture(files: Array<string>) {
  const workspace = fileURLToPath(new URL('../../../../../', import.meta.url));
  // Stay under the API package so the public Void imports resolve through its
  // installed workspace dependency, including on a package-only CI build.
  const root = await mkdtemp(
    await packageFixturePath(import.meta.dirname, '.tmp-kitchen-sink-source-'),
  );
  try {
    // Keep runtime tests independent of the app's build-generated .void config.
    await writeFile(join(root, 'tsconfig.json'), '{}');
    await Promise.all(
      files.map(async (file) => {
        const target = join(root, file);
        await mkdir(dirname(target), { recursive: true });
        await copyFile(join(workspace, 'playground/kitchen-sink', file), target);
      }),
    );
    return {
      root,
      cleanup: async () =>
        await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }),
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }
}
