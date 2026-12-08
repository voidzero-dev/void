import { describe, expect, it } from 'vite-plus/test';
import {
  DEFAULT_IMAGE_CACHE_TTL,
  DEFAULT_MINIMUM_REMOTE_CACHE_TTL,
  parseCacheControl,
  remoteCacheTtl,
} from '../../src/shared/image-cache-ttl.ts';

describe('image-cache-ttl', () => {
  it('defaults both TTLs to 4 hours (14_400s)', () => {
    expect(DEFAULT_IMAGE_CACHE_TTL).toBe(14_400);
    expect(DEFAULT_MINIMUM_REMOTE_CACHE_TTL).toBe(14_400);
  });

  it('parses Cache-Control directives case-insensitively and handles quoted values', () => {
    expect(parseCacheControl('Public, S-MaxAge="600", Max-Age=60, IMMUTABLE')).toEqual({
      noStore: false,
      noCache: false,
      isPrivate: false,
      immutable: true,
      sMaxAge: 600,
      maxAge: 60,
    });
    expect(parseCacheControl('private, max-age=3600, no-cache="set-cookie"')).toEqual({
      noStore: false,
      noCache: true,
      isPrivate: true,
      immutable: false,
      sMaxAge: null,
      maxAge: 3600,
    });
  });

  it('returns the floor for no-store, no-cache, or private even alongside max-age', () => {
    const settings = { defaultCacheTtl: 86_400, minimumRemoteCacheTtl: 14_400 };
    expect(remoteCacheTtl('no-store, max-age=99999', settings)).toBe(14_400);
    expect(remoteCacheTtl('no-cache, s-maxage=99999', settings)).toBe(14_400);
    expect(remoteCacheTtl('private, max-age=99999', settings)).toBe(14_400);
  });

  it('prefers s-maxage over max-age and raises to minimumRemoteCacheTtl', () => {
    const settings = { defaultCacheTtl: 14_400, minimumRemoteCacheTtl: 3600 };
    expect(remoteCacheTtl('public, s-maxage=7200, max-age=60', settings)).toBe(7200);
    expect(remoteCacheTtl('public, max-age=60', settings)).toBe(3600);
    expect(remoteCacheTtl('public, max-age=86400', settings)).toBe(86_400);
  });

  it('uses the larger of defaultCacheTtl and minimumRemoteCacheTtl when header is missing or unusable', () => {
    expect(remoteCacheTtl(null, { defaultCacheTtl: 14_400, minimumRemoteCacheTtl: 3600 })).toBe(
      14_400,
    );
    expect(remoteCacheTtl('', { defaultCacheTtl: 600, minimumRemoteCacheTtl: 14_400 })).toBe(
      14_400,
    );
    expect(
      remoteCacheTtl('max-age=invalid', { defaultCacheTtl: 10_000, minimumRemoteCacheTtl: 5000 }),
    ).toBe(10_000);
  });
});
