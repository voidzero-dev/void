import { describe, expect, it } from 'vite-plus/test';
import { CONTENT_CLASS, contentClass } from '../../src/content-class.ts';

describe('contentClass', () => {
  it.each([
    ['/api', null, CONTENT_CLASS.api],
    ['/api/llms.txt', 'text/plain', CONTENT_CLASS.api],
    ['/LLMS.TXT', null, CONTENT_CLASS.llms],
    ['/docs/llms-small.txt', null, CONTENT_CLASS.llms],
    ['/llms-full.txt', 'text/plain', CONTENT_CLASS.llms],
    ['/robots.txt', 'text/html', CONTENT_CLASS.robots],
    ['/sitemap-0.xml', null, CONTENT_CLASS.robots],
    ['/sitemap.xml', 'application/xml', CONTENT_CLASS.robots],
    ['/sitemap.xml.gz', null, CONTENT_CLASS.robots],
    ['/blog/rss.xml', null, CONTENT_CLASS.robots],
    ['/index.atom', null, CONTENT_CLASS.robots],
    ['/feed', 'application/atom+xml; charset=utf-8', CONTENT_CLASS.robots],
    ['/feed', 'application/rss+xml', CONTENT_CLASS.robots],
    ['/guide.MD', null, CONTENT_CLASS.markdown],
    ['/guide', 'text/markdown; charset=utf-8', CONTENT_CLASS.markdown],
    ['/about.html', null, CONTENT_CLASS.page],
    ['/about', 'TEXT/HTML; charset=utf-8', CONTENT_CLASS.page],
    ['/_void/pages/about.json', 'application/json', CONTENT_CLASS.data],
    ['/.well-known/security.txt', null, CONTENT_CLASS.data],
    ['/status', 'application/problem+json', CONTENT_CLASS.data],
    ['/assets/app-1a2b.js', 'text/html', CONTENT_CLASS.asset],
    ['/og', 'image/png', CONTENT_CLASS.asset],
    ['/docs/v1.2', 'text/html', CONTENT_CLASS.page],
    ['/wp-login.php', null, CONTENT_CLASS.other],
    ['/.env', null, CONTENT_CLASS.other],
    ['/events', 'text/event-stream', CONTENT_CLASS.other],
    ['/', null, CONTENT_CLASS.other],
  ])('%s with %s is class %d', (path, type, expected) => {
    expect(contentClass(path, type)).toBe(expected);
  });
});
