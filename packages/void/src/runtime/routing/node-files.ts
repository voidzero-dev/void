/** Serves the client build on Node.js, Bun and Deno. Workers have the ASSETS binding for this. */
import { existsSync, readdirSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { findDeployFile, PUBLIC_FILE_CACHE_CONTROL, resolveDeployFiles } from '@void/edge';
import type { HeaderRule } from '@void/edge';
import { parseAccept } from 'hono/utils/accept';
import mime from 'mime';
import { join, relative } from 'pathslash';
import type { AssetBinding } from '../env/bindings.ts';
import type { AppFileList } from './files.ts';

const CHUNK_SIZE = 64 * 1024;

/** Opens the file when something reads it, so an answer that is refused or dropped holds nothing open. */
function readFileRange(path: string, start: number, end: number): ReadableStream<Uint8Array> {
  let handle: FileHandle | undefined;
  let cancelled = false;
  let position = start;
  const close = async (): Promise<void> => {
    const opened = handle;
    handle = undefined;
    await opened?.close();
  };
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          handle ??= await open(path);
          const buffer = new Uint8Array(Math.min(CHUNK_SIZE, end - position));
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
          if (cancelled) {
            await close();
            return;
          }
          if (bytesRead === 0) {
            throw new Error(`${path} got shorter while it was sent.`);
          }
          position += bytesRead;
          controller.enqueue(buffer.subarray(0, bytesRead));
          if (position === end) {
            await close();
            controller.close();
          }
        } catch (error) {
          await close();
          throw error;
        }
      },
      async cancel() {
        cancelled = true;
        await close();
      },
    },
    { highWaterMark: 0 },
  );
}

/** The bytes a `Range` header asks for, or null when the file has none of them. */
function parseRange(header: string, size: number): { start: number; end: number } | null {
  const [, first, last] = /^bytes=(\d*)-(\d*)$/.exec(header) ?? [];
  if (first === undefined || (first === '' && last === '')) {
    // Several ranges, or another unit: the whole file is a valid answer.
    return { start: 0, end: size };
  }
  const start = first === '' ? Math.max(size - Number(last), 0) : Number(first);
  const end = first === '' || last === '' ? size : Math.min(Number(last) + 1, size);
  return start < end ? { start, end } : null;
}

/** The encodings a client accepts, best first. */
function acceptedEncodings(header: string | null, available: Iterable<string>): Array<string> {
  const accepted = new Map(
    parseAccept(header ?? '').map(({ type, q }) => [type.toLowerCase(), q] as const),
  );
  const identity = accepted.get('identity') ?? 0;
  const quality = (name: string): number => accepted.get(name) ?? accepted.get('*') ?? 0;
  return [...available]
    .filter((name) => quality(name) > 0 && quality(name) >= identity)
    .sort((a, b) => quality(b) - quality(a));
}

/** Files that were added to the output after the build, which its list can't have. */
function listAddedFiles(directory: string, list: AppFileList): Array<string> {
  if (!existsSync(directory)) {
    return [];
  }
  const known = new Set([
    ...Object.keys(list.files),
    ...(list.internal ?? []),
    ...(list.ignored ?? []),
  ]);
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => `/${relative(directory, join(entry.parentPath, entry.name))}`)
    .filter((path) => !known.has(path));
}

/** The build's list with the files that are in `directory` now. */
export function readNodeFileList(
  directory: URL | null,
  list: AppFileList,
  rules: ReadonlyArray<HeaderRule>,
): AppFileList {
  const added = directory ? listAddedFiles(fileURLToPath(directory), list) : [];
  if (added.length === 0) {
    return list;
  }
  const { files, policies } = resolveDeployFiles(
    added.map((path) => ({ path, fingerprinted: false })),
    rules,
  );
  const shifted = Object.entries(files).map(
    ([path, policy]) => [path, policy + list.policies.length] as const,
  );
  return {
    ...list,
    policies: [...list.policies, ...policies],
    files: Object.fromEntries([...Object.entries(list.files), ...shifted]),
    notFoundPages: list.notFoundPages?.concat(added.filter((path) => path.endsWith('/404.html'))),
  };
}

/** The type a deploy to Cloudflare or a Void platform gives a file, which has none when it's unknown. */
function fileContentType(name: string): string | null {
  const type = mime.getType(name);
  return type?.startsWith('text/') ? `${type}; charset=utf-8` : type;
}

/**
 * An ASSETS binding that answers as Cloudflare's does, and only for names the build knows, so the
 * disk never decides what is a file.
 */
export function createNodeAssets(
  directory: URL | null,
  list: AppFileList,
  precompressed: ReadonlyMap<string, URL> = new Map(),
): AssetBinding {
  const root = directory && fileURLToPath(directory);
  const files = {
    ...list.files,
    ...Object.fromEntries((list.internal ?? []).map((path) => [path, 0] as const)),
  };
  const encoded = new Map(
    [...precompressed].flatMap(([encoding, url]) => {
      const path = fileURLToPath(url);
      return existsSync(path) ? [[encoding, path] as const] : [];
    }),
  );
  return {
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      let match = findDeployFile(files, pathname);
      if (match && 'redirect' in match && request.redirect === 'follow') {
        match = findDeployFile(files, match.redirect);
      }
      if (root === null || match === undefined) {
        return new Response('Not Found', { status: 404 });
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 405 });
      }
      if ('redirect' in match) {
        const headers = { Location: match.redirect + search };
        return new Response(null, { status: 307, headers });
      }
      const { name } = match;
      let path = root + name.slice(1);
      let file = await stat(path).catch(() => null);
      if (!file?.isFile()) {
        return new Response('Not Found', { status: 404 });
      }
      const type = fileContentType(name);
      const headers = new Headers({
        ...(type !== null && { 'Content-Type': type }),
        'Accept-Ranges': 'bytes',
        'Cache-Control': PUBLIC_FILE_CACHE_CONTROL,
        // From the file itself, since a server can replace one before it starts.
        ETag: `W/"${file.size.toString(36)}-${Math.trunc(file.mtimeMs).toString(36)}"`,
      });
      const range = request.headers.get('Range');
      if (encoded.size > 0 && name.startsWith('/assets/')) {
        headers.set('Vary', 'Accept-Encoding');
        for (const encoding of range
          ? []
          : acceptedEncodings(request.headers.get('Accept-Encoding'), encoded.keys())) {
          const variant = `${encoded.get(encoding)}${name.slice(1)}`;
          const compressed = await stat(variant).catch(() => null);
          if (compressed) {
            path = variant;
            file = compressed;
            headers.set('Content-Encoding', encoding);
            break;
          }
        }
      }
      const known = request.headers.get('If-None-Match');
      const etag = headers.get('ETag');
      if (known !== null && known.split(',').some((tag) => ['*', etag].includes(tag.trim()))) {
        headers.delete('Content-Type');
        headers.delete('Content-Encoding');
        return new Response(null, { status: 304, headers });
      }
      const { size } = file;
      // `If-Range` needs a strong validator, which these files don't have, so it asks for them whole.
      const part =
        range && request.method === 'GET' && !request.headers.has('If-Range')
          ? parseRange(range, size)
          : { start: 0, end: size };
      if (!part) {
        headers.set('Content-Range', `bytes */${size}`);
        return new Response(null, { status: 416, headers });
      }
      const { start, end } = part;
      headers.set('Content-Length', String(end - start));
      const partial = end - start < size;
      if (partial) {
        headers.set('Content-Range', `bytes ${start}-${end - 1}/${size}`);
      }
      return new Response(
        request.method === 'HEAD' || start === end ? null : readFileRange(path, start, end),
        { status: partial ? 206 : 200, headers },
      );
    },
  };
}
