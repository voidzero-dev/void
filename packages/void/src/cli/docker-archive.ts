/**
 * Read the output of `docker save` into what an OCI registry push needs: a manifest, the
 * config blob and the layer blobs. Handles both formats Docker writes: the classic
 * docker-archive (`manifest.json` naming a config file and layer tars) and the OCI image layout
 * newer Docker writes (`index.json` and `blobs/sha256/…`), whose manifest is pushed unchanged so
 * the image keeps its digest.
 */
import { createHash } from 'node:crypto';
import type { OciBlob } from '@void/deploy-cloudflare/api';

const OCI_MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
const DOCKER_MANIFEST = 'application/vnd.docker.distribution.manifest.v2+json';
const INDEX_TYPES = new Set([
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
]);

/** A blob read from the archive, ready to push. */
export type DockerArchiveBlob = OciBlob &
  Readonly<{ mediaType: string; bytes: Uint8Array<ArrayBuffer> }>;

export type DockerArchiveImage = Readonly<{
  repoTags: ReadonlyArray<string>;
  manifest: Readonly<{ bytes: Uint8Array<ArrayBuffer>; mediaType: string; digest: string }>;
  config: DockerArchiveBlob;
  layers: ReadonlyArray<DockerArchiveBlob>;
}>;

const decoder = new TextDecoder();

function field(header: Uint8Array, offset: number, length: number): string {
  const bytes = header.subarray(offset, offset + length);
  const end = bytes.indexOf(0);
  return decoder.decode(end === -1 ? bytes : bytes.subarray(0, end));
}

function normalize(path: string): string {
  return path.replace(/^\.\//, '').replace(/\/+$/, '');
}

/** The regular files of a tar archive by path. Entries are views into `bytes`, not copies. */
export function readTarFiles(bytes: Uint8Array<ArrayBuffer>): Map<string, Uint8Array<ArrayBuffer>> {
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  let longName: string | undefined;
  let offset = 0;
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      break;
    }
    const size = Number.parseInt(field(header, 124, 12).trim() || '0', 8);
    if (!Number.isSafeInteger(size) || offset + 512 + size > bytes.length) {
      throw new Error('The Docker image archive is truncated or not a tar file.');
    }
    const type = String.fromCharCode(header[156] || 48);
    const body = bytes.subarray(offset + 512, offset + 512 + size);
    const prefix =
      decoder.decode(header.subarray(257, 262)) === 'ustar' ? field(header, 345, 155) : '';
    const name =
      longName ?? (prefix ? `${prefix}/${field(header, 0, 100)}` : field(header, 0, 100));
    longName = undefined;
    if (type === 'L') {
      // GNU long name for the next entry.
      longName = field(body, 0, body.length);
    } else if (type === 'x') {
      // PAX extended header; only `path` matters here.
      const path = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(decoder.decode(body))?.[1];
      longName = path;
    } else if (type === '0' || type === '7') {
      files.set(normalize(name), body);
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

function sha256(bytes: Uint8Array): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

function blob(
  digest: string,
  mediaType: string,
  bytes: Uint8Array<ArrayBuffer>,
): DockerArchiveBlob {
  return { digest, size: bytes.byteLength, mediaType, bytes, open: async () => bytes };
}

function json<T>(bytes: Uint8Array | undefined, what: string): T {
  if (!bytes) {
    throw new Error(`The Docker image archive has no ${what}.`);
  }
  try {
    return JSON.parse(decoder.decode(bytes)) as T;
  } catch {
    throw new Error(`The Docker image archive's ${what} is not JSON.`);
  }
}

type Descriptor = {
  mediaType?: string;
  digest?: string;
  size?: number;
  platform?: { os?: string; architecture?: string };
  annotations?: Record<string, string>;
};

function blobPath(digest: string | undefined): string {
  if (!digest || !/^sha256:[a-f0-9]{64}$/.test(digest)) {
    throw new Error('The Docker image archive names a malformed blob digest.');
  }
  return `blobs/sha256/${digest.slice('sha256:'.length)}`;
}

function described(
  files: Map<string, Uint8Array<ArrayBuffer>>,
  descriptor: Descriptor | undefined,
) {
  const bytes = files.get(blobPath(descriptor?.digest));
  if (!bytes || bytes.byteLength !== descriptor?.size) {
    throw new Error(`The Docker image archive is missing blob ${descriptor?.digest}.`);
  }
  return bytes;
}

function readOciLayout(files: Map<string, Uint8Array<ArrayBuffer>>): DockerArchiveImage {
  const index = json<{ manifests?: Array<Descriptor> }>(files.get('index.json'), 'index.json');
  let descriptor = index.manifests?.[0];
  if (index.manifests?.length !== 1 || !descriptor) {
    throw new Error('The Docker image archive must hold exactly one image.');
  }
  const repoTags = [descriptor.annotations?.['io.containerd.image.name']].filter(
    (tag): tag is string => typeof tag === 'string',
  );
  // `docker save` from the containerd image store writes an index; Cloudflare runs linux/amd64.
  while (descriptor.mediaType && INDEX_TYPES.has(descriptor.mediaType)) {
    const nested: { manifests?: Array<Descriptor> } = json<{ manifests?: Array<Descriptor> }>(
      described(files, descriptor),
      'image index',
    );
    descriptor = nested.manifests?.find(
      (entry) => entry.platform?.os === 'linux' && entry.platform.architecture === 'amd64',
    );
    if (!descriptor) {
      throw new Error('The Docker image archive has no linux/amd64 image.');
    }
  }
  const bytes = described(files, descriptor);
  const manifest = json<{ mediaType?: string; config?: Descriptor; layers?: Array<Descriptor> }>(
    bytes,
    'image manifest',
  );
  const mediaType = manifest.mediaType ?? descriptor.mediaType ?? OCI_MANIFEST;
  if (mediaType !== OCI_MANIFEST && mediaType !== DOCKER_MANIFEST) {
    throw new Error(`The Docker image archive has a manifest of type "${mediaType}".`);
  }
  const part = (entry: Descriptor | undefined) =>
    blob(
      entry?.digest ?? '',
      entry?.mediaType ?? 'application/octet-stream',
      described(files, entry),
    );
  return {
    repoTags,
    manifest: { bytes, mediaType, digest: sha256(bytes) },
    config: part(manifest.config),
    layers: (manifest.layers ?? []).map(part),
  };
}

function descriptorOf({ mediaType, digest, size }: DockerArchiveBlob): Descriptor {
  return { mediaType, digest, size };
}

function readClassic(files: Map<string, Uint8Array<ArrayBuffer>>): DockerArchiveImage {
  const images = json<
    Array<{ Config?: string; RepoTags?: Array<string> | null; Layers?: Array<string> }>
  >(files.get('manifest.json'), 'manifest.json');
  const image = images[0];
  if (images.length !== 1 || !image?.Config || !Array.isArray(image.Layers)) {
    throw new Error('The Docker image archive must hold exactly one image.');
  }
  const read = (path: string) => {
    const bytes = files.get(normalize(path));
    if (!bytes) {
      throw new Error(`The Docker image archive is missing ${path}.`);
    }
    return bytes;
  };
  const configBytes = read(image.Config);
  const config = blob(sha256(configBytes), 'application/vnd.oci.image.config.v1+json', configBytes);
  const layers = image.Layers.map((path) => {
    const bytes = read(path);
    const gzip = bytes[0] === 0x1f && bytes[1] === 0x8b;
    return blob(
      sha256(bytes),
      gzip
        ? 'application/vnd.oci.image.layer.v1.tar+gzip'
        : 'application/vnd.oci.image.layer.v1.tar',
      bytes,
    );
  });
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: OCI_MANIFEST,
      config: descriptorOf(config),
      layers: layers.map(descriptorOf),
    }),
  );
  return {
    repoTags: image.RepoTags ?? [],
    manifest: { bytes, mediaType: OCI_MANIFEST, digest: sha256(bytes) },
    config,
    layers,
  };
}

/** The single image in a `docker save` archive. */
export function readDockerArchive(bytes: Uint8Array<ArrayBuffer>): DockerArchiveImage {
  const files = readTarFiles(bytes);
  const image = files.has('index.json') ? readOciLayout(files) : readClassic(files);
  if (image.layers.length === 0) {
    throw new Error('The Docker image archive has no layers.');
  }
  return image;
}
