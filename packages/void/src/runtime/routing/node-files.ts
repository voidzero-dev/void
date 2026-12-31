/** Serves the client build on Node.js, Bun and Deno. Workers have the ASSETS binding for this. */
import { existsSync, readdirSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  deployFileUrls,
  findDeployFile,
  PUBLIC_FILE_CACHE_CONTROL,
  resolveDeployFiles,
} from '@void/edge';
import type { HeaderRule } from '@void/edge';
import { parseAccept } from 'hono/utils/accept';
import mime from 'mime';
import { join, relative } from 'pathslash';
import { readPortableFileName } from '../../shared/portable-file-name.ts';
import { PRIVATE_PROJECT_FILES } from '../../shared/private-project-files.ts';
import type { AssetBinding } from '../env/bindings.ts';
import type { AppFileList } from './files.ts';
import { isCompressedBody } from './followed-body.ts';
import { findServedFile } from './static-asset-marker.ts';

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

/** Files that no deploy uploads, as a pattern: private ones, Cloudflare's rules and build records. */
const NEVER_SERVED = new RegExp(
  `/(?:${PRIVATE_PROJECT_FILES.map((name) => name.replaceAll('.', String.raw`\.`).replaceAll('*', '[^/]*')).join('|')}|\\.DS_Store)(?:/|$)|^/(?:\\.vite/|\\.assetsignore$|_headers$|_redirects$)`,
);

/**
 * Files that were added to the output after the build, which its list can't have, such as prerendered
 * pages. Each path has its name on disk.
 */
function listAddedFiles(directory: string, list: AppFileList): Map<string, string> {
  if (!existsSync(directory)) {
    return new Map();
  }
  const known = new Set([
    ...Object.keys(list.files),
    ...(list.internal ?? []),
    ...(list.ignored ?? []),
  ]);
  return new Map(
    readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => `/${relative(directory, join(entry.parentPath, entry.name))}`)
      .filter((name) => !known.has(name) && !NEVER_SERVED.test(name))
      .map((name) => [readPortableFileName(name), name] as const)
      .filter(([path]) => !known.has(path)),
  );
}

/** The build's list with the files that are in `directory` now. */
export function readNodeFileList(
  directory: URL | null,
  list: AppFileList,
  rules: ReadonlyArray<HeaderRule>,
): AppFileList {
  const names = directory
    ? listAddedFiles(fileURLToPath(directory), list)
    : new Map<string, string>();
  if (names.size === 0) {
    return list;
  }
  const added = [...names.keys()];
  const known = Object.keys(list.files);
  const all = [...known, ...added];
  const { files, policies } = resolveDeployFiles(
    all.map((path) => ({ path, fingerprinted: false })),
    rules,
  );
  // Beside an added file named `about`, the build's `about.html` has another URL than before.
  const builtUrl = deployFileUrls(known);
  const url = deployFileUrls(all);
  const changed = [...known.filter((path) => url(path) !== builtUrl(path)), ...added];
  const shifted = changed.map((path) => [path, files[path] + list.policies.length] as const);
  return {
    ...list,
    policies: [...list.policies, ...policies],
    files: Object.fromEntries([...Object.entries(list.files), ...shifted]),
    // The build couldn't compare these with the routes and pages, so the router does it.
    routed: [...(list.routed ?? []), ...changed],
    notFoundPages: list.notFoundPages?.concat(added.filter((path) => path.endsWith('/404.html'))),
    portableNames: {
      ...list.portableNames,
      ...Object.fromEntries([...names].filter(([path, name]) => path !== name)),
    },
  };
}

/** The type a deploy to Cloudflare or a Void platform gives a file, which has none when it's unknown. */
function fileContentType(name: string): string | null {
  const type = mime.getType(name);
  return type?.startsWith('text/') ? `${type}; charset=utf-8` : type;
}

/** Adds a header's name to `Vary`, which a rule or middleware may have set. */
function withVary(response: Response, name: string): Response {
  const names = response.headers.get('Vary')?.split(/\s*,\s*/) ?? [];
  if (names.some((known) => known === '*' || known.toLowerCase() === name.toLowerCase())) {
    return response;
  }
  const varied = new Response(response.body, response);
  varied.headers.append('Vary', name);
  return varied;
}

type NodeAssets = AssetBinding & {
  /**
   * The last step before an answer is sent. The app gets each file as it is, so middleware can read
   * and change it. One that is still whole is sent compressed, when the browser accepts that. The
   * build's compressed copy also takes the place of what `compress()` makes of the file.
   */
  finish: (request: Request, response: Response) => Promise<Response>;
};

type SentFile = Readonly<{
  path: string;
  start: number;
  end: number;
  /** Its compressed copies, by encoding. */
  variants: ReadonlyMap<string, string>;
}>;

/** Bun reads a file itself, and then knows its length. It drops `Content-Length` for a stream. */
type BunRuntime = { file: (path: string) => { slice: (start: number, end: number) => Blob } };

/** A file's size and tag, or null when it isn't one. */
async function findTag(path: string): Promise<{ size: number; etag: string } | null> {
  const file = await stat(path).catch(() => null);
  // From the file itself, since a server can replace one before it starts.
  return file?.isFile()
    ? {
        size: file.size,
        etag: `"${file.size.toString(36)}-${Math.trunc(file.mtimeMs).toString(36)}"`,
      }
    : null;
}

/**
 * An ASSETS binding that answers as Cloudflare's does, and only for names the build knows, so the
 * disk never decides what is a file.
 */
export function createNodeAssets(
  directory: URL | null,
  list: AppFileList,
  precompressed: ReadonlyMap<string, URL> = new Map(),
): NodeAssets {
  const root = directory && fileURLToPath(directory);
  const files = {
    ...list.files,
    ...Object.fromEntries((list.internal ?? []).map((path) => [path, 0] as const)),
  };
  const pathOnDisk = (name: string) => root + (list.portableNames?.[name] ?? name).slice(1);
  const encoded = new Map(
    [...precompressed].flatMap(([encoding, url]) => {
      const path = fileURLToPath(url);
      return existsSync(path) ? [[encoding, path] as const] : [];
    }),
  );
  /** By the response, and by its body, since a route can send that in a response of its own. */
  const sent = new WeakMap<Response | ReadableStream, SentFile>();
  const { Bun } = globalThis as { Bun?: BunRuntime };
  const findVariants = (name: string) =>
    new Map(
      name.startsWith('/assets/')
        ? [...encoded].map(([encoding, folder]) => [encoding, folder + name.slice(1)] as const)
        : [],
    );
  /** The file that a response has. One that the app sent without its body is known by the request. */
  const findSent = (request: Request, response: Response): SentFile | undefined =>
    sent.get(response) ??
    (response.body && sent.get(response.body)) ??
    sent.get(findServedFile(request) ?? response);
  return {
    async finish(request, app) {
      const file = findSent(request, app);
      if (!file) {
        return app;
      }
      const { path, start, end } = file;
      const { body } = app;
      const isCompressed = body !== null && isCompressedBody(body);
      const isEncoded = app.headers.has('Content-Encoding');
      // An encoding from the app is the file's own, so no copy of the build has the same bytes.
      const variants = isEncoded && !isCompressed ? new Map<string, string>() : file.variants;
      const response = variants.size > 0 ? withVary(app, 'Accept-Encoding') : app;
      const isHead = request.method === 'HEAD';
      if (!isHead && body === null) {
        return response;
      }
      const encodings =
        response.status === 200
          ? acceptedEncodings(request.headers.get('Accept-Encoding'), variants.keys())
          : [];
      for (const encoding of encodings) {
        const variant = variants.get(encoding) ?? '';
        const compressed = await stat(variant).catch(() => null);
        if (compressed) {
          if (isCompressed) {
            // This closes the file. It fails when reading the file did, and the copy is sent then too.
            void response.body?.cancel().catch(() => {});
          }
          const answer = new Response(
            isHead
              ? null
              : Bun
                ? Bun.file(variant).slice(0, compressed.size)
                : readFileRange(variant, 0, compressed.size),
            response,
          );
          answer.headers.set('Content-Encoding', encoding);
          answer.headers.set('Content-Length', String(compressed.size));
          return answer;
        }
      }
      // Encoded, only the stream of the file itself still has its bytes.
      const isFile = !isEncoded || (body !== null && sent.has(body));
      return Bun && !isHead && isFile
        ? new Response(Bun.file(path).slice(start, end), response)
        : response;
    },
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
      const path = pathOnDisk(name);
      const file = await findTag(path);
      if (!file) {
        return new Response('Not Found', { status: 404 });
      }
      const { etag, size } = file;
      const type = fileContentType(name);
      const headers = new Headers({
        ...(type !== null && { 'Content-Type': type }),
        'Accept-Ranges': 'bytes',
        'Cache-Control': PUBLIC_FILE_CACHE_CONTROL,
        ETag: `W/${etag}`,
      });
      const range = request.headers.get('Range');
      const send = (body: ReadableStream | null, status: number, start = 0, end = size) => {
        const response = new Response(body, { status, headers });
        const file = { path, start, end, variants: findVariants(name) };
        sent.set(response, file);
        if (body) {
          sent.set(body, file);
        }
        return response;
      };
      const known = request.headers.get('If-None-Match');
      const tags = known?.split(',').map((tag) => tag.trim().replace(/^W\//, '')) ?? [];
      if (tags.some((tag) => tag === '*' || tag === etag)) {
        headers.delete('Content-Type');
        return send(null, 304);
      }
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
      const body =
        request.method === 'HEAD' || start === end ? null : readFileRange(path, start, end);
      return send(body, partial ? 206 : 200, start, end);
    },
  };
}
