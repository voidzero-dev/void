import { describe, expect, it } from 'vite-plus/test';
import { keepsPageInstance, pageIdentity } from '../../src/pages/page-identity.ts';
import { committedRouteUrl, pageRouteUrl, prerenderedRouteUrl } from '../../src/pages/url.ts';

describe('page route URLs', () => {
  it('renders a visit at its page data URL and hash', () => {
    expect(pageRouteUrl('/posts?page=2', { fetchUrl: '/posts?page=2', hash: '#top' })).toBe(
      '/posts?page=2#top',
    );
    // A rewrite keeps the public URL the page data names.
    expect(pageRouteUrl('/~1', { fetchUrl: '/~1', hash: '' })).toBe('/~1');
    expect(pageRouteUrl('', { fetchUrl: '/fallback?x=1', hash: '#h' })).toBe('/fallback?x=1#h');
  });

  it("keeps the visitor's query when static page data left it out", () => {
    expect(pageRouteUrl('/docs', { fetchUrl: '/docs?tab=api', hash: '' })).toBe('/docs?tab=api');
    expect(pageRouteUrl('/docs', { fetchUrl: '/docs.html?tab=api', hash: '#h' })).toBe(
      '/docs?tab=api#h',
    );
    expect(pageRouteUrl('/docs', { fetchUrl: '/docs/index.html', hash: '' })).toBe('/docs');
    // Data for another path is not static data for this visit.
    expect(pageRouteUrl('/login', { fetchUrl: '/account?next=1', hash: '' })).toBe('/login');
  });

  it('encodes the decoded path page data holds', () => {
    expect(pageRouteUrl('/café', { fetchUrl: '/caf%C3%A9?x=1', hash: '' })).toBe('/caf%C3%A9?x=1');
  });

  it("follows the browser once a visit committed, keeping the page's spelling of its path", () => {
    expect(committedRouteUrl('/docs', '/docs.html?tab=api#h')).toBe('/docs?tab=api#h');
    expect(committedRouteUrl('/docs', '/docs/?tab=api')).toBe('/docs?tab=api');
    expect(committedRouteUrl('/posts?page=2', '/posts?page=3#c')).toBe('/posts?page=3#c');
    // A newer visit moved the browser to another page.
    expect(committedRouteUrl('/docs', '/blog?x=1')).toBe('/blog?x=1');
    expect(committedRouteUrl('', '/a?b#c')).toBe('/a?b#c');
  });

  it('hydrates prerendered HTML at the URL it was rendered with', () => {
    expect(prerenderedRouteUrl('/docs', '/docs?tab=api#h')).toBe('/docs#h');
    expect(prerenderedRouteUrl('/docs', '/docs.html?tab=api')).toBe('/docs');
    // Without a query there is nothing the HTML lacks.
    expect(prerenderedRouteUrl('/docs', '/docs#h')).toBeNull();
    // Server-rendered page data carries the query.
    expect(prerenderedRouteUrl('/docs?tab=api', '/docs?tab=api')).toBeNull();
  });
});

describe('page identity', () => {
  const post = (id: string) => ({ component: 'posts/[id]', params: { id } });

  it('is the page component and its params, in any order', () => {
    expect(pageIdentity({ component: 'a', params: { x: '1', y: '2' } })).toBe(
      pageIdentity({ component: 'a', params: { y: '2', x: '1' } }),
    );
    expect(pageIdentity({ component: 'a', params: { x: '1' } })).not.toBe(
      pageIdentity({ component: 'a', params: { x: '2' } }),
    );
    expect(pageIdentity({ component: 'a' })).toBe(pageIdentity({ component: 'a', params: {} }));
  });

  it.each([
    ['the same identity', post('1'), post('1'), undefined, true],
    ['other params', post('1'), post('2'), undefined, false],
    ['other params with preserveState', post('1'), post('2'), true, true],
    ['the same identity with preserveState: false', post('1'), post('1'), false, false],
    ['another page component with preserveState', post('1'), { component: 'about' }, true, false],
  ] as const)('keeps the instance for %s: %s', (_case, current, next, preserveState, kept) => {
    expect(keepsPageInstance(current, next, preserveState)).toBe(kept);
  });
});
