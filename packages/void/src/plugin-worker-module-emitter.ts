import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import MagicString from 'magic-string';
import { basename, dirname, extname, relative } from 'pathslash';
import type { Plugin } from 'vite';

/** Keep letters, digits, `.`, `_` and `-`: the name ends up inside a JS import string. */
function safeFileStem(stem: string): string {
  let safe = '';
  for (const char of stem) {
    const code = char.charCodeAt(0);
    const allowed =
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      char === '.' ||
      char === '_' ||
      char === '-';
    safe += allowed ? char : '_';
  }
  return safe || 'module';
}

type WorkerModuleEmitter = {
  external(path: string, extension?: string): { id: string; external: true };
  buildStart(): void;
  renderChunk: NonNullable<Plugin['renderChunk']>;
};

/** Emit imported Worker modules once, with paths relative to each importing chunk. */
export function workerModuleEmitter(onEmit?: (fileName: string) => void): WorkerModuleEmitter {
  // The external id carries a key, not the path: Rolldown escapes ids in the output.
  // The random marker keeps app strings that look like an id from being rewritten.
  const marker = `__VOID_MODULE_${randomBytes(8).toString('hex')}__`;
  const files: Array<{ path: string; extension: string }> = [];
  const keys = new Map<string, number>();
  // Each file keeps its own name and extension. Assets with the same bytes would
  // otherwise be merged, and the extension picks the module type.
  const fileNames = new Map<string, string>();
  const usedFileNames = new Set<string>();

  return {
    external(path: string, extension = extname(path)) {
      let key = keys.get(path);
      if (key === undefined) {
        key = files.push({ path, extension }) - 1;
        keys.set(path, key);
      }
      return { id: `${marker}${key}${marker}`, external: true };
    },
    buildStart() {
      fileNames.clear();
      usedFileNames.clear();
    },
    renderChunk: {
      filter: { code: marker },
      handler(code, chunk) {
        const emit = (path: string, extension: string): string => {
          let fileName = fileNames.get(path);
          if (fileName === undefined) {
            const stem = safeFileStem(basename(path, extname(path)));
            fileName = stem + extension;
            for (let count = 2; usedFileNames.has(fileName.toLowerCase()); count++) {
              fileName = `${stem}${count}${extension}`;
            }
            usedFileNames.add(fileName.toLowerCase());
            fileNames.set(path, fileName);
            onEmit?.(fileName);
            this.emitFile({
              type: 'asset',
              fileName,
              originalFileName: path,
              source: readFileSync(path),
            });
          }
          return fileName;
        };
        const output = new MagicString(code);
        let start = code.indexOf(marker);
        while (start !== -1) {
          const keyStart = start + marker.length;
          const end = code.indexOf(marker, keyStart);
          if (end === -1) {
            break;
          }
          const keyText = code.slice(keyStart, end);
          const file = keyText === String(Number(keyText)) ? files[Number(keyText)] : undefined;
          if (!file) {
            start = code.indexOf(marker, keyStart);
            continue;
          }
          const importPath = relative(dirname(chunk.fileName), emit(file.path, file.extension));
          const cursor = end + marker.length;
          output.update(
            start,
            cursor,
            importPath.startsWith('./') || importPath.startsWith('../')
              ? importPath
              : './' + importPath,
          );
          start = code.indexOf(marker, cursor);
        }
        return {
          code: output.toString(),
          map: this.environment.config.build.sourcemap
            ? output.generateMap({ hires: 'boundary' })
            : null,
        };
      },
    },
  };
}
