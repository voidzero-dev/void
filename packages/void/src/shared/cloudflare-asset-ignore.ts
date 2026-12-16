import { readFileSync } from 'node:fs';
import ignore from 'ignore';
import { join } from 'pathslash';

/** Paths the native Cloudflare deployment omits from its asset upload. */
export function cloudflareAssetIgnore(directory: string): ignore.Ignore {
  const ignored = ignore().add(['.DS_Store', '.env', '.env.*', '.dev.vars', '.dev.vars.*']);
  const ignorePath = join(directory, '.assetsignore');
  try {
    ignored.add(readFileSync(ignorePath, 'utf8'));
  } catch (cause) {
    if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')) {
      throw cause;
    }
  }
  ignored.add(['/.assetsignore', '/_headers', '/_redirects']);
  return ignored;
}
