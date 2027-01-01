import { describe, expect, it, vi } from 'vite-plus/test';
import {
  cloudflareWorkerMetadata,
  encodeBase64,
  encodeWorkerScriptForm,
  encodeWorkerVersionBody,
} from '../../src/api/index.ts';
import type { CloudflareWorkerUpload } from '../../src/api/index.ts';

const upload: CloudflareWorkerUpload = {
  mainModule: 'index.js',
  compatibilityDate: '2026-02-12',
  compatibilityFlags: ['nodejs_compat'],
  bindings: [
    { type: 'plain_text', name: 'MODE', text: 'production' },
    { type: 'd1', name: 'DB', id: 'd1-id' },
    { type: 'inherit', name: 'TOKEN', version_id: 'version-1' },
    { type: 'service', name: 'PROXY', service: 'void-proxy', entrypoint: 'Images' },
  ],
  unsafeBindings: [{ type: 'future_binding', name: 'X', setting: 1 }],
  assets: { jwt: 'completion', config: { not_found_handling: 'none' } },
  observability: { enabled: true, logs: { invocation_logs: true, head_sampling_rate: 1 } },
  tailConsumers: [{ service: 'void-tail' }],
  placement: { mode: 'smart' },
  annotations: { 'workers/message': 'deploy' },
  modules: [
    { name: 'index.js', type: 'esm', content: 'export default {};' },
    { name: 'data.bin', type: 'data', content: new Uint8Array([0, 1, 2]) },
    { name: 'lib/legacy.cjs', type: 'cjs', content: new Blob(['module.exports = 1;']) },
  ],
};

describe('cloudflareWorkerMetadata', () => {
  it('writes Cloudflare field names, appends unsafe bindings and leaves out unset settings', () => {
    expect(cloudflareWorkerMetadata(upload)).toEqual({
      main_module: 'index.js',
      compatibility_date: '2026-02-12',
      compatibility_flags: ['nodejs_compat'],
      bindings: [
        { type: 'plain_text', name: 'MODE', text: 'production' },
        { type: 'd1', name: 'DB', id: 'd1-id' },
        { type: 'inherit', name: 'TOKEN', version_id: 'version-1' },
        { type: 'service', name: 'PROXY', service: 'void-proxy', entrypoint: 'Images' },
        { type: 'future_binding', name: 'X', setting: 1 },
      ],
      assets: { jwt: 'completion', config: { not_found_handling: 'none' } },
      observability: { enabled: true, logs: { invocation_logs: true, head_sampling_rate: 1 } },
      tail_consumers: [{ service: 'void-tail' }],
      placement: { mode: 'smart' },
      annotations: { 'workers/message': 'deploy' },
    });
  });

  it('sends an empty binding list rather than omitting it', () => {
    expect(cloudflareWorkerMetadata({ mainModule: 'a.js' })).toEqual({
      main_module: 'a.js',
      bindings: [],
    });
  });
});

describe('encodeBase64', () => {
  it.each([0, 1, 2, 3, 0x80_00 + 5])(
    'gives the same text natively and by hand for %i bytes',
    (size) => {
      const bytes = Uint8Array.from({ length: size }, (_, index) => index % 256);
      const expected = btoa(String.fromCharCode(...bytes));
      const toBase64 = vi.fn(() => expected);
      expect(encodeBase64(Object.assign(bytes.slice(), { toBase64 }))).toBe(expected);
      expect(toBase64).toHaveBeenCalledOnce();
      expect(encodeBase64(Object.assign(bytes.slice(), { toBase64: undefined }))).toBe(expected);
    },
  );
});

describe('encodeWorkerVersionBody', () => {
  it('inlines each module as base64 with its content type', async () => {
    const body = await encodeWorkerVersionBody(upload);
    expect(body).toMatchObject({ main_module: 'index.js', compatibility_date: '2026-02-12' });
    expect(body.modules).toEqual([
      {
        name: 'index.js',
        content_type: 'application/javascript+module',
        content_base64: btoa('export default {};'),
      },
      { name: 'data.bin', content_type: 'application/octet-stream', content_base64: 'AAEC' },
      {
        name: 'lib/legacy.cjs',
        content_type: 'application/javascript',
        content_base64: btoa('module.exports = 1;'),
      },
    ]);
  });
});

describe('encodeWorkerScriptForm', () => {
  it('sends the metadata part, then one typed part per module named by its path', async () => {
    const form = encodeWorkerScriptForm(upload);
    expect([...form.keys()]).toEqual(['metadata', 'index.js', 'data.bin', 'lib/legacy.cjs']);
    const metadata = form.get('metadata') as File;
    expect(metadata.type).toBe('application/json');
    expect(JSON.parse(await metadata.text())).toEqual(cloudflareWorkerMetadata(upload));
    const main = form.get('index.js') as File;
    expect(main.name).toBe('index.js');
    expect(main.type).toBe('application/javascript+module');
    expect(await main.text()).toBe('export default {};');
    expect(new Uint8Array(await (form.get('data.bin') as File).arrayBuffer())).toEqual(
      new Uint8Array([0, 1, 2]),
    );
    // The multipart body Cloudflare receives carries each part's Content-Type.
    const wire = await new Response(form).text();
    expect(wire).toContain('name="lib/legacy.cjs"; filename="lib/legacy.cjs"');
    expect(wire).toContain('Content-Type: application/javascript\r\n');
  });
});
