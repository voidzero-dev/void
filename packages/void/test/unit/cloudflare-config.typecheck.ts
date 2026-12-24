import { describe, it } from 'vite-plus/test';
import { defineConfig } from '../../src/config-entry.ts';

interface SharedVectorizeIndex {
  binding: string;
  index_name: string;
  remote?: boolean;
}

describe('cloudflare.vectorize types', () => {
  it('accepts entries that only bind an index, typed the way a shared config types them', () => {
    const constant = [{ binding: 'PRODUCTS', index_name: 'products', remote: true }] as const;
    defineConfig({ cloudflare: { vectorize: constant } });

    const named: Array<SharedVectorizeIndex> = [{ binding: 'PRODUCTS', index_name: 'products' }];
    defineConfig({ cloudflare: { vectorize: named } });
  });

  it('accepts and checks the settings that create an index', () => {
    const settings = {
      binding: 'PRODUCTS',
      index_name: 'products',
      dimensions: 768,
      metric: 'cosine',
      metadata_indexes: { category: 'string' },
    } as const;
    defineConfig({ cloudflare: { vectorize: [settings] } });
    const metric = { ...settings, metric: 'manhattan' } as const;
    // @ts-expect-error -- Cloudflare has no such metric.
    defineConfig({ cloudflare: { vectorize: [metric] } });
    const metadata = { ...settings, metadata_indexes: { at: 'date' } } as const;
    // @ts-expect-error -- Metadata indexes hold strings, numbers or booleans.
    defineConfig({ cloudflare: { vectorize: [metadata] } });
  });
});
