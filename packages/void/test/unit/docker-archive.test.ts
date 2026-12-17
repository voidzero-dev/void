import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vite-plus/test';
import { readDockerArchive, readTarFiles } from '../../src/cli/docker-archive.ts';

const encoder = new TextEncoder();

/** A minimal ustar archive of regular files, with a GNU long-name entry for long paths. */
function tar(files: Record<string, string | Uint8Array>): Uint8Array<ArrayBuffer> {
  const chunks: Array<Uint8Array> = [];
  const entry = (name: string, body: Uint8Array, type: string) => {
    const header = new Uint8Array(512);
    header.set(encoder.encode(name.slice(0, 100)), 0);
    header.set(encoder.encode('0000644\0'), 100);
    header.set(encoder.encode(`${body.byteLength.toString(8).padStart(11, '0')}\0`), 124);
    header.set(encoder.encode('        '), 148);
    header[156] = type.charCodeAt(0);
    header.set(encoder.encode('ustar\u000000'), 257);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.set(encoder.encode(`${checksum.toString(8).padStart(6, '0')}\0 `), 148);
    chunks.push(header, body, new Uint8Array((512 - (body.byteLength % 512)) % 512));
  };
  for (const [name, content] of Object.entries(files)) {
    const body = typeof content === 'string' ? encoder.encode(content) : content;
    if (name.length > 100) {
      entry('././@LongLink', encoder.encode(`${name}\0`), 'L');
    }
    entry(name, body, '0');
  }
  chunks.push(new Uint8Array(1024));
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');

describe('readTarFiles', () => {
  it('reads regular files, long names and the ./ prefix', () => {
    const long = `${'d/'.repeat(60)}file.txt`;
    const files = readTarFiles(tar({ './a.txt': 'hello', [long]: 'deep' }));
    expect(new TextDecoder().decode(files.get('a.txt'))).toBe('hello');
    expect(new TextDecoder().decode(files.get(long))).toBe('deep');
  });

  it('rejects a truncated archive', () => {
    expect(() => readTarFiles(tar({ 'a.txt': 'x'.repeat(200) }).slice(0, 600))).toThrow(
      'truncated',
    );
  });
});

describe('readDockerArchive', () => {
  it('builds an OCI manifest for a classic docker-archive', async () => {
    const config = '{"architecture":"amd64","os":"linux"}';
    const layer = 'layer-tar-bytes';
    const image = readDockerArchive(
      tar({
        'manifest.json': JSON.stringify([
          { Config: `${sha(config)}.json`, RepoTags: ['app:latest'], Layers: ['abc/layer.tar'] },
        ]),
        [`${sha(config)}.json`]: config,
        'abc/layer.tar': layer,
      }),
    );
    expect(image.repoTags).toEqual(['app:latest']);
    expect(image.config).toMatchObject({
      digest: `sha256:${sha(config)}`,
      size: config.length,
      mediaType: 'application/vnd.oci.image.config.v1+json',
    });
    expect(image.layers.map(({ digest, mediaType }) => ({ digest, mediaType }))).toEqual([
      { digest: `sha256:${sha(layer)}`, mediaType: 'application/vnd.oci.image.layer.v1.tar' },
    ]);
    expect(new TextDecoder().decode((await image.layers[0].open(undefined)) as Uint8Array)).toBe(
      layer,
    );
    expect(JSON.parse(new TextDecoder().decode(image.manifest.bytes))).toEqual({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: image.config && {
        mediaType: image.config.mediaType,
        digest: image.config.digest,
        size: image.config.size,
      },
      layers: [
        {
          mediaType: 'application/vnd.oci.image.layer.v1.tar',
          digest: `sha256:${sha(layer)}`,
          size: layer.length,
        },
      ],
    });
    expect(image.manifest.digest).toBe(`sha256:${sha(image.manifest.bytes)}`);
  });

  it('keeps the manifest of an OCI layout unchanged, choosing linux/amd64 from an index', () => {
    const config = '{"os":"linux","architecture":"amd64"}';
    const layer = new Uint8Array([0x1f, 0x8b, 1, 2, 3]);
    const manifest = JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      config: {
        mediaType: 'application/vnd.oci.image.config.v1+json',
        digest: `sha256:${sha(config)}`,
        size: config.length,
      },
      layers: [
        {
          mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip',
          digest: `sha256:${sha(layer)}`,
          size: layer.length,
        },
      ],
    });
    const nested = JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [
        {
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          digest: `sha256:${sha('arm')}`,
          size: 3,
          platform: { os: 'linux', architecture: 'arm64' },
        },
        {
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          digest: `sha256:${sha(manifest)}`,
          size: manifest.length,
          platform: { os: 'linux', architecture: 'amd64' },
        },
      ],
    });
    const image = readDockerArchive(
      tar({
        'oci-layout': '{"imageLayoutVersion":"1.0.0"}',
        'index.json': JSON.stringify({
          schemaVersion: 2,
          manifests: [
            {
              mediaType: 'application/vnd.oci.image.index.v1+json',
              digest: `sha256:${sha(nested)}`,
              size: nested.length,
              annotations: { 'io.containerd.image.name': 'docker.io/library/app:latest' },
            },
          ],
        }),
        [`blobs/sha256/${sha(nested)}`]: nested,
        [`blobs/sha256/${sha(manifest)}`]: manifest,
        [`blobs/sha256/${sha(config)}`]: config,
        [`blobs/sha256/${sha(layer)}`]: layer,
      }),
    );
    expect(image.repoTags).toEqual(['docker.io/library/app:latest']);
    expect(new TextDecoder().decode(image.manifest.bytes)).toBe(manifest);
    expect(image.manifest).toMatchObject({
      digest: `sha256:${sha(manifest)}`,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
    });
    expect(image.config.digest).toBe(`sha256:${sha(config)}`);
    expect(image.layers.map((entry) => entry.mediaType)).toEqual([
      'application/vnd.oci.image.layer.v1.tar+gzip',
    ]);
  });

  it('rejects an archive with more than one image', () => {
    expect(() =>
      readDockerArchive(
        tar({ 'manifest.json': JSON.stringify([{ Config: 'a', Layers: [] }, { Config: 'b' }]) }),
      ),
    ).toThrow('exactly one image');
  });
});
