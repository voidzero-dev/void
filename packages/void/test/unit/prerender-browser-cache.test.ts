import { existsSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { packageFixturePath } from '../../../../test/fixture-dir.ts';
import {
  PrerenderBrowserCache,
  browserRunCacheKey,
  extractRemoteAssetUrls,
  isPrerenderCacheDisabled,
} from '../../src/prerender-browser-cache.ts';

const TMP = packageFixturePath(import.meta.dirname, '__tmp_browser_cache__');
const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);

afterEach(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe('browserRunCacheKey', () => {
  it('canonicalizes object keys and isolates backends', () => {
    const a = browserRunCacheKey('remote-cloudflare', 'screenshot', {
      html: '<p>hi</p>',
      viewport: { width: 1200, height: 630 },
    });
    const b = browserRunCacheKey('remote-cloudflare', 'screenshot', {
      viewport: { height: 630, width: 1200 },
      html: '<p>hi</p>',
    });
    const local = browserRunCacheKey('local-chromium', 'screenshot', {
      html: '<p>hi</p>',
      viewport: { width: 1200, height: 630 },
    });
    expect(a).toBe(b);
    expect(a).not.toBe(local);
  });
});

describe('extractRemoteAssetUrls', () => {
  it('extracts deduplicated http(s) URLs from html, CSS url(), and tag lists while ignoring data URIs', () => {
    const urls = extractRemoteAssetUrls({
      html: `
        <style>
          @font-face { src: url("https://fonts.example/inter.woff2"); }
          .bg { background: url(https://cdn.example/bg.png); }
        </style>
        <img src="https://cdn.example/logo.png?v=1&amp;size=lg" />
        <img src="data:image/png;base64,AAAA" />
        <img src="https://cdn.example/bg.png" />
      `,
      addStyleTag: [{ url: 'https://cdn.example/style.css' }],
    });
    expect(urls).toEqual([
      'https://cdn.example/bg.png',
      'https://cdn.example/logo.png?v=1&size=lg',
      'https://cdn.example/style.css',
      'https://fonts.example/inter.woff2',
    ]);
  });

  it('extracts srcset candidates, unquoted attributes, CSS @import, and addStyleTag[].content URLs', () => {
    const urls = extractRemoteAssetUrls({
      html: `
        <style>
          @import "https://fonts.example/base.css";
          @import 'https://fonts.example/theme.css';
        </style>
        <img
          srcset="https://cdn.example/cdn-cgi/image/w=400,f=auto/hero.png 400w, https://cdn.example/hero-2x.png 2x"
          src=https://cdn.example/unquoted.png
        />
        <video poster=https://cdn.example/poster.jpg></video>
      `,
      addStyleTag: [
        {
          content: `
            @import "https://fonts.example/injected.css";
            .card { background-image: url('https://cdn.example/injected-bg.png'); }
          `,
        },
      ],
    });
    expect(urls).toEqual([
      'https://cdn.example/cdn-cgi/image/w=400,f=auto/hero.png',
      'https://cdn.example/hero-2x.png',
      'https://cdn.example/injected-bg.png',
      'https://cdn.example/poster.jpg',
      'https://cdn.example/unquoted.png',
      'https://fonts.example/base.css',
      'https://fonts.example/injected.css',
      'https://fonts.example/theme.css',
    ]);
  });
});

describe('PrerenderBrowserCache', () => {
  it('hits disk with zero network calls when payload has no remote assets', async () => {
    const headFetch = vi.fn();
    const cache = new PrerenderBrowserCache({ cacheDir: join(TMP, 'c1'), headFetch });
    const opts = { html: '<h1>Hello</h1>', viewport: { width: 1200, height: 630 } };

    expect(await cache.get('remote-cloudflare', 'screenshot', opts)).toBeNull();
    await cache.set('remote-cloudflare', 'screenshot', opts, {
      bytes: PNG,
      contentType: 'image/png',
    });

    const hit = await cache.get('remote-cloudflare', 'screenshot', opts);
    expect(hit?.bytes).toEqual(PNG);
    expect(hit?.contentType).toBe('image/png');
    expect(headFetch).not.toHaveBeenCalled();
  });

  it('respects VOID_PRERENDER_CACHE=0', () => {
    expect(isPrerenderCacheDisabled({ VOID_PRERENDER_CACHE: '0' })).toBe(true);
    expect(isPrerenderCacheDisabled({ VOID_PRERENDER_CACHE: 'false' })).toBe(true);
    expect(isPrerenderCacheDisabled({ VOID_PRERENDER_CACHE: '1' })).toBe(false);
    expect(isPrerenderCacheDisabled({})).toBe(false);
  });

  it.each([
    { cacheControl: 'public, max-age=3600, immutable', lifetime: 3600 },
    { cacheControl: 'max-age=3600, s-maxage=60, immutable', lifetime: 60 },
    { cacheControl: 'max-age=0, immutable', lifetime: 0 },
    { cacheControl: 'immutable', lifetime: 0 },
  ])(
    'revalidates the ETag after $lifetime seconds for "$cacheControl"',
    async ({ cacheControl, lifetime }) => {
      let clock = 1_000_000;
      let etag = '"v1"';
      const headFetch = vi.fn(
        async () =>
          new Response(null, {
            headers: { 'cache-control': cacheControl, etag },
          }),
      );
      const cacheDir = join(TMP, 'c2');
      const opts = { html: '<img src="https://cdn.example/font.woff2" />' };
      const newBuild = () => new PrerenderBrowserCache({ cacheDir, headFetch, now: () => clock });
      await newBuild().set('remote-cloudflare', 'screenshot', opts, {
        bytes: PNG,
        contentType: 'image/png',
      });
      expect(headFetch).toHaveBeenCalledTimes(1);

      if (lifetime > 0) {
        clock += lifetime * 1000 - 1;
        expect((await newBuild().get('remote-cloudflare', 'screenshot', opts))?.bytes).toEqual(PNG);
        expect(headFetch).toHaveBeenCalledTimes(1);
        clock++;
      }
      expect((await newBuild().get('remote-cloudflare', 'screenshot', opts))?.bytes).toEqual(PNG);
      expect(headFetch).toHaveBeenCalledTimes(2);

      etag = '"v2"';
      clock += lifetime * 1000;
      expect(await newBuild().get('remote-cloudflare', 'screenshot', opts)).toBeNull();
      expect(headFetch).toHaveBeenCalledTimes(3);
    },
  );

  it('step 2: deduplicates HEAD revalidation across cards sharing a URL and invalidates when ETag changes', async () => {
    let clock = 1_000_000;
    let currentEtag = '"v1"';
    const headFetch = vi.fn(
      async () =>
        new Response(null, {
          status: 200,
          headers: { 'cache-control': 'no-cache', etag: currentEtag },
        }),
    );
    const cacheDir = join(TMP, 'c3');
    const card1 = { html: '<img src="https://cdn.example/logo.png" /><p>Card 1</p>' };
    const card2 = { html: '<img src="https://cdn.example/logo.png" /><p>Card 2</p>' };

    const build1 = new PrerenderBrowserCache({ cacheDir, headFetch, now: () => clock });
    await Promise.all([
      build1.set('remote-cloudflare', 'screenshot', card1, {
        bytes: PNG,
        contentType: 'image/png',
      }),
      build1.set('remote-cloudflare', 'screenshot', card2, {
        bytes: PNG,
        contentType: 'image/png',
      }),
    ]);
    // Both cards share the logo URL → only 1 HEAD during build 1!
    expect(headFetch).toHaveBeenCalledTimes(1);

    // Build 2 with same ETag → 1 deduplicated HEAD across both cards, both hit!
    clock += 60_000;
    const build2 = new PrerenderBrowserCache({ cacheDir, headFetch, now: () => clock });
    const [hit1, hit2] = await Promise.all([
      build2.get('remote-cloudflare', 'screenshot', card1),
      build2.get('remote-cloudflare', 'screenshot', card2),
    ]);
    expect(hit1?.bytes).toEqual(PNG);
    expect(hit2?.bytes).toEqual(PNG);
    expect(headFetch).toHaveBeenCalledTimes(2);

    // Build 3 with changed ETag → 1 deduplicated HEAD, both miss!
    currentEtag = '"v2"';
    clock += 60_000;
    const build3 = new PrerenderBrowserCache({ cacheDir, headFetch, now: () => clock });
    const [miss1, miss2] = await Promise.all([
      build3.get('remote-cloudflare', 'screenshot', card1),
      build3.get('remote-cloudflare', 'screenshot', card2),
    ]);
    expect(miss1).toBeNull();
    expect(miss2).toBeNull();
    expect(headFetch).toHaveBeenCalledTimes(3);
  });

  it.each([200, 405])(
    'uses the bounded fallback when an immutable asset has no validator (HEAD %i)',
    async (status) => {
      let clock = 1_000_000;
      const headFetch = vi.fn(
        async () => new Response(null, { status, headers: { 'cache-control': 'immutable' } }),
      );
      const cacheDir = join(TMP, 'c4');
      const opts = { html: '<img src="https://no-head.example/pic.png" />' };

      const build1 = new PrerenderBrowserCache({ cacheDir, headFetch, now: () => clock });
      await build1.set('remote-cloudflare', 'screenshot', opts, {
        bytes: PNG,
        contentType: 'image/png',
      });

      // 2 hours later (< 4h floor): still reused
      clock += 2 * 60 * 60 * 1000;
      const build2 = new PrerenderBrowserCache({ cacheDir, headFetch, now: () => clock });
      expect((await build2.get('remote-cloudflare', 'screenshot', opts))?.bytes).toEqual(PNG);

      // 5 hours later (> 4h floor): expired, misses cache
      clock += 3 * 60 * 60 * 1000;
      const build3 = new PrerenderBrowserCache({ cacheDir, headFetch, now: () => clock });
      expect(await build3.get('remote-cloudflare', 'screenshot', opts)).toBeNull();
    },
  );

  it('writes entries atomically and prunes expired, orphan, and oldest entries past caps', async () => {
    const cacheDir = join(TMP, 'prune-cap');
    const nowMs = Date.now();
    const cache = new PrerenderBrowserCache({
      cacheDir,
      now: () => nowMs,
      maxEntries: 2,
      maxBytes: 1024 * 1024,
      maxAgeMs: 24 * 60 * 60 * 1000,
    });

    const opts1 = { html: '<p>one</p>' };
    const opts2 = { html: '<p>two</p>' };
    const opts3 = { html: '<p>three</p>' };
    await cache.set('remote-cloudflare', 'screenshot', opts1, {
      bytes: PNG,
      contentType: 'image/png',
    });
    await cache.set('remote-cloudflare', 'screenshot', opts2, {
      bytes: PNG,
      contentType: 'image/png',
    });
    await cache.set('remote-cloudflare', 'screenshot', opts3, {
      bytes: PNG,
      contentType: 'image/png',
    });

    // Ensure no leftover .tmp files from atomic writes.
    expect(readdirSync(cacheDir).some((name) => name.endsWith('.tmp'))).toBe(false);

    // Backdate entry 1 (oldest, beyond maxAgeMs) and entry 2 (older than entry 3), plus create an orphan .bin.
    const k1 = browserRunCacheKey('remote-cloudflare', 'screenshot', opts1);
    const k2 = browserRunCacheKey('remote-cloudflare', 'screenshot', opts2);
    const k3 = browserRunCacheKey('remote-cloudflare', 'screenshot', opts3);
    const expiredSec = Math.floor((nowMs - 48 * 60 * 60 * 1000) / 1000);
    const olderSec = Math.floor((nowMs - 60 * 1000) / 1000);
    utimesSync(join(cacheDir, `${k1}.bin`), expiredSec, expiredSec);
    utimesSync(join(cacheDir, `${k1}.json`), expiredSec, expiredSec);
    utimesSync(join(cacheDir, `${k2}.bin`), olderSec, olderSec);
    utimesSync(join(cacheDir, `${k2}.json`), olderSec, olderSec);
    writeFileSync(join(cacheDir, 'orphan.bin'), PNG);

    cache.prune();
    expect(existsSync(join(cacheDir, 'orphan.bin'))).toBe(false);
    expect(existsSync(join(cacheDir, `${k1}.bin`))).toBe(false);
    expect(existsSync(join(cacheDir, `${k2}.bin`))).toBe(true);
    expect(existsSync(join(cacheDir, `${k3}.bin`))).toBe(true);

    // Tightening maxEntries to 1 evicts the older entry (k2) while keeping k3.
    const tightCache = new PrerenderBrowserCache({
      cacheDir,
      now: () => nowMs,
      maxEntries: 1,
    });
    tightCache.prune();
    expect(existsSync(join(cacheDir, `${k2}.bin`))).toBe(false);
    expect(existsSync(join(cacheDir, `${k3}.bin`))).toBe(true);
  });
});
