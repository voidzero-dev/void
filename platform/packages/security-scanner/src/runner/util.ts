import { constants } from 'node:fs';
import { open, rename } from 'node:fs/promises';

/** A positive finite number, floored; anything else counts as 0. */
export function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Writes to a temp name, then renames, so a reader never sees half a file. */
export async function writeWhole(path: string, text: string): Promise<void> {
  const temp = `${path}.tmp`;
  const handle = await open(
    temp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
    0o644,
  );
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, path);
}
