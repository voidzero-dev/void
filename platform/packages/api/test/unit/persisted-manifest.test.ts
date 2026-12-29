import { describe, expect, it } from 'vite-plus/test';
import { readPreviousDeployManifest } from '../../src/deploy/persisted-manifest.ts';

describe('readPreviousDeployManifest', () => {
  it('reads the queues of a manifest and nothing else', () => {
    const queues = [{ name: 'jobs', bindingName: 'JOBS', maxRetries: null }];
    const websocket = { routes: [], classes: [], migrations: [null] };
    expect(readPreviousDeployManifest(JSON.stringify({ version: 1, websocket, queues }))).toEqual({
      queues,
    });
  });

  it('rejects invalid queue history instead of treating it as empty', () => {
    const raw = JSON.stringify({ queues: [null] });
    expect(() => readPreviousDeployManifest(raw)).toThrow('Invalid persisted deployment history');
  });
});
