import { afterEach, expect, it, vi } from 'vite-plus/test';
import {
  addLocalQueueProducers,
  applyLocalD1PreviewIds,
} from '../../src/plugin-cloudflare-config.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('warns once for an inferred binding shared by queue files', () => {
  vi.stubEnv('CLOUDFLARE_VITE_BUILD', undefined);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const worker = { env: {} };
  const queues = [
    { filePath: 'a-b.ts', name: 'a-b', bindingName: 'QUEUE_A_B' },
    { filePath: 'a_b.ts', name: 'a_b', bindingName: 'QUEUE_A_B' },
    { filePath: 'inbox.ts', name: 'inbox', bindingName: 'QUEUE_INBOX' },
  ];

  expect(addLocalQueueProducers(worker, () => ({ queues, reserved: [] }))).toEqual(['QUEUE_INBOX']);
  expect(worker.env).toEqual({ QUEUE_INBOX: { type: 'queue', name: 'inbox' } });
  expect(log).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining(
      'Queue files a-b.ts, a_b.ts share binding QUEUE_A_B. Void skips inference for this binding. Rename the conflicting files so each queue has a distinct binding.',
    ),
  );
});

it('gives the dev server the preview D1 database that void db commands use', () => {
  const worker = {
    env: {
      DB: { type: 'd1' as const, id: 'production-id' },
      OTHER: { type: 'd1' as const, id: 'other-id' },
    },
  };

  applyLocalD1PreviewIds(worker, [
    {
      d1_databases: [
        { binding: 'DB', database_id: 'production-id', preview_database_id: 'preview-id' },
        { binding: 'OTHER', database_id: 'other-id' },
      ],
    },
  ]);

  expect(worker.env).toEqual({
    DB: { type: 'd1', id: 'preview-id' },
    OTHER: { type: 'd1', id: 'other-id' },
  });
});

it('takes the local D1 ID from the first settings that declare the binding', () => {
  const worker = {
    env: {
      DB: { type: 'd1' as const, id: 'staging-id' },
      PLAIN: { type: 'd1' as const, id: 'plain-staging-id' },
    },
  };

  applyLocalD1PreviewIds(worker, [
    {
      d1_databases: [
        { binding: 'DB', database_id: 'staging-id', preview_database_id: 'staging-preview' },
        { binding: 'PLAIN', database_id: 'plain-staging-id' },
      ],
    },
    {
      d1_databases: [
        { binding: 'DB', database_id: 'production-id', preview_database_id: 'preview-id' },
        { binding: 'PLAIN', database_id: 'plain-id', preview_database_id: 'plain-preview' },
      ],
    },
    undefined,
  ]);

  expect(worker.env).toEqual({
    DB: { type: 'd1', id: 'staging-preview' },
    PLAIN: { type: 'd1', id: 'plain-staging-id' },
  });
});
