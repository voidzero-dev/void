import { describe, expect, it } from 'vite-plus/test';
import {
  absolutizeHead,
  resolveHead,
  renderHeadToString,
  renderHtmlAttrs,
  renderBodyAttrs,
} from '../../src/pages/head.ts';
import type { HeadConfig, HeadDescriptor } from '../../src/pages/head.ts';

describe('resolveHead', () => {
  it('returns undefined when all inputs are undefined', () => {
    expect(resolveHead(undefined, undefined, undefined)).toBeUndefined();
  });

  it('returns config head when it is the only layer', () => {
    const config: HeadConfig = { title: 'My Site' };
    expect(resolveHead(config, undefined, undefined)).toEqual({ title: 'My Site' });
  });

  it('page title wins over middleware and config', () => {
    const config: HeadConfig = { title: 'Config' };
    const middleware: HeadDescriptor = { title: 'Middleware' };
    const page: HeadDescriptor = { title: 'Page' };
    expect(resolveHead(config, middleware, page)?.title).toBe('Page');
  });

  it('middleware title wins over config when no page title', () => {
    const config: HeadConfig = { title: 'Config' };
    const middleware: HeadDescriptor = { title: 'Middleware' };
    expect(resolveHead(config, middleware, undefined)?.title).toBe('Middleware');
  });

  it('applies titleTemplate from config', () => {
    const config: HeadConfig = { titleTemplate: '%s | My Site' };
    const page: HeadDescriptor = { title: 'About' };
    expect(resolveHead(config, undefined, page)?.title).toBe('About | My Site');
  });

  it('uses a default title from config or middleware as written', () => {
    const config: HeadConfig = { title: 'My Site', titleTemplate: '%s · My Site' };
    expect(resolveHead(config, undefined, undefined)?.title).toBe('My Site');
    expect(resolveHead(config, undefined, { title: 'About' })?.title).toBe('About · My Site');
    const middleware: HeadDescriptor = { title: 'Dashboard' };
    expect(resolveHead(config, middleware, undefined)?.title).toBe('Dashboard');
  });

  it('middleware titleTemplate wins over config', () => {
    const config: HeadConfig = { titleTemplate: '%s | My Site' };
    const middleware: HeadConfig = { titleTemplate: '%s | Admin' };
    const page: HeadDescriptor = { title: 'Users' };
    expect(resolveHead(config, middleware, page)?.title).toBe('Users | Admin');
  });

  it('applies middleware titleTemplate without a config template', () => {
    const middleware: HeadConfig = { titleTemplate: '%s | Admin' };
    const page: HeadDescriptor = { title: 'Users' };
    expect(resolveHead(undefined, middleware, page)?.title).toBe('Users | Admin');
  });

  it('falls back to config titleTemplate when middleware sets none', () => {
    const config: HeadConfig = { titleTemplate: '%s | My Site' };
    const middleware: HeadConfig = { meta: [{ name: 'robots', content: 'noindex' }] };
    const page: HeadDescriptor = { title: 'Users' };
    expect(resolveHead(config, middleware, page)?.title).toBe('Users | My Site');
  });

  it('drops the config titleTemplate when middleware sets an empty one', () => {
    const config: HeadConfig = { titleTemplate: '%s | My Site' };
    const middleware: HeadConfig = { titleTemplate: '' };
    const page: HeadDescriptor = { title: 'Users' };
    expect(resolveHead(config, middleware, page)?.title).toBe('Users');
  });

  it('page titleTemplate wins over middleware and config', () => {
    const config: HeadConfig = { titleTemplate: '%s | My Site' };
    const middleware: HeadConfig = { titleTemplate: '%s | Admin' };
    const page: HeadConfig = { title: 'Users', titleTemplate: '%s - Team' };
    expect(resolveHead(config, middleware, page)?.title).toBe('Users - Team');
    expect(resolveHead(config, undefined, page)?.title).toBe('Users - Team');
  });

  it('lets a page skip the template with an empty string or `%s`', () => {
    const config: HeadConfig = { titleTemplate: '%s | My App' };
    const middleware: HeadConfig = { titleTemplate: '%s | Admin' };
    const title = 'My App | Questions & Answers';
    for (const titleTemplate of ['', '%s']) {
      expect(resolveHead(config, middleware, { title, titleTemplate })?.title).toBe(title);
      expect(resolveHead(config, undefined, { title, titleTemplate })?.title).toBe(title);
    }
  });

  it('does not wrap a default title with a page titleTemplate alone', () => {
    const middleware: HeadConfig = { title: 'Dashboard', titleTemplate: '%s | Admin' };
    const page: HeadConfig = { titleTemplate: '%s | Reports' };
    expect(resolveHead(undefined, middleware, page)?.title).toBe('Dashboard');
  });

  it('keeps the middleware or config template when the page sets none', () => {
    const config: HeadConfig = { titleTemplate: '%s | My Site' };
    const middleware: HeadConfig = { titleTemplate: '%s | Admin' };
    const page: HeadConfig = { title: 'Users', titleTemplate: undefined };
    expect(resolveHead(config, middleware, page)?.title).toBe('Users | Admin');
    expect(resolveHead(config, undefined, page)?.title).toBe('Users | My Site');
  });

  it('does not emit a page titleTemplate, or a head for a template alone', () => {
    const page: HeadConfig = { title: 'Users', titleTemplate: '%s | Team' };
    expect(resolveHead(undefined, undefined, page)).toEqual({ title: 'Users | Team' });
    expect(resolveHead(undefined, undefined, { titleTemplate: '%s | Team' })).toBeUndefined();
  });

  it('inserts a title containing `$` replacement patterns as written', () => {
    const middleware: HeadConfig = { titleTemplate: '%s | Admin' };
    for (const title of ['A $& B', 'Price $` x', "x $' y", 'Tom $$ Jerry', '$1 off']) {
      expect(resolveHead(undefined, middleware, { title })?.title).toBe(`${title} | Admin`);
    }
  });

  it('does not emit titleTemplate in the resolved head', () => {
    const middleware: HeadConfig = { titleTemplate: '%s | Admin' };
    const page: HeadDescriptor = { title: 'Users' };
    expect(resolveHead(undefined, middleware, page)).toEqual({ title: 'Users | Admin' });
  });

  it('deduplicates meta by name — page wins', () => {
    const config: HeadConfig = {
      meta: [{ name: 'description', content: 'Config desc' }],
    };
    const page: HeadDescriptor = {
      meta: [{ name: 'description', content: 'Page desc' }],
    };
    const result = resolveHead(config, undefined, page);
    expect(result?.meta).toEqual([{ name: 'description', content: 'Page desc' }]);
  });

  it('deduplicates meta by property — page wins', () => {
    const config: HeadConfig = {
      meta: [{ property: 'og:title', content: 'Config OG' }],
    };
    const page: HeadDescriptor = {
      meta: [{ property: 'og:title', content: 'Page OG' }],
    };
    const result = resolveHead(config, undefined, page);
    expect(result?.meta).toEqual([{ property: 'og:title', content: 'Page OG' }]);
  });

  it('appends non-conflicting meta entries', () => {
    const config: HeadConfig = {
      // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- HTML declares the canonical UTF-8 encoding label.
      meta: [{ charset: 'utf-8' }],
    };
    const page: HeadDescriptor = {
      meta: [{ name: 'description', content: 'Hello' }],
    };
    const result = resolveHead(config, undefined, page);
    expect(result?.meta).toHaveLength(2);
    // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- HTML declares the canonical UTF-8 encoding label.
    expect(result?.meta![0]).toEqual({ charset: 'utf-8' });
    expect(result?.meta![1]).toEqual({ name: 'description', content: 'Hello' });
  });

  it('concatenates link entries across layers', () => {
    const config: HeadConfig = {
      link: [{ rel: 'icon', href: '/favicon.ico' }],
    };
    const page: HeadDescriptor = {
      link: [{ rel: 'canonical', href: 'https://example.com' }],
    };
    const result = resolveHead(config, undefined, page);
    expect(result?.link).toHaveLength(2);
    expect(result?.link![0].rel).toBe('icon');
    expect(result?.link![1].rel).toBe('canonical');
  });

  it('concatenates script entries across layers', () => {
    const config: HeadConfig = {
      script: [{ src: '/analytics.js' }],
    };
    const middleware: HeadDescriptor = {
      script: [{ innerHTML: "console.log('hi')" }],
    };
    const result = resolveHead(config, middleware, undefined);
    expect(result?.script).toHaveLength(2);
    expect(result?.script![0].src).toBe('/analytics.js');
    expect(result?.script![1].innerHTML).toBe("console.log('hi')");
  });

  it('shallow-merges htmlAttrs — page wins conflicts', () => {
    const config: HeadConfig = { htmlAttrs: { lang: 'en', dir: 'ltr' } };
    const page: HeadDescriptor = { htmlAttrs: { lang: 'fr' } };
    const result = resolveHead(config, undefined, page);
    expect(result?.htmlAttrs).toEqual({ lang: 'fr', dir: 'ltr' });
  });

  it('shallow-merges bodyAttrs — page wins conflicts', () => {
    const config: HeadConfig = { bodyAttrs: { class: 'light' } };
    const page: HeadDescriptor = { bodyAttrs: { class: 'dark' } };
    const result = resolveHead(config, undefined, page);
    expect(result?.bodyAttrs).toEqual({ class: 'dark' });
  });

  it('returns undefined when layers are defined but empty', () => {
    expect(resolveHead({}, {}, {})).toBeUndefined();
  });
});

describe('absolutizeHead', () => {
  const page = (meta: NonNullable<HeadDescriptor['meta']>): HeadDescriptor => ({ meta });

  it('resolves a root-relative crawler URL against the request', () => {
    const head = page([{ property: 'og:image', content: '/og-image.jpg' }]);
    expect(absolutizeHead(head, 'https://app.test/docs/intro')?.meta).toEqual([
      { property: 'og:image', content: 'https://app.test/og-image.jpg' },
    ]);
  });

  it('resolves every meta tag that must be absolute', () => {
    const keys = [
      'og:image',
      'og:image:url',
      'og:image:secure_url',
      'og:video',
      'og:video:url',
      'og:video:secure_url',
      'og:audio',
      'og:audio:url',
      'og:audio:secure_url',
      'og:url',
    ];
    const head = page(keys.map((property) => ({ property, content: '/shared' })));
    for (const entry of absolutizeHead(head, 'https://app.test/blog/post')!.meta!) {
      expect(entry.content).toBe('https://app.test/shared');
    }
  });

  it('resolves twitter:image by name', () => {
    const head = page([{ name: 'twitter:image', content: '/card.png' }]);
    expect(absolutizeHead(head, 'https://app.test/')?.meta![0]?.content).toBe(
      'https://app.test/card.png',
    );
  });

  it('keeps absolute, protocol-relative and other values as written', () => {
    const meta: NonNullable<HeadDescriptor['meta']> = [
      { property: 'og:image', content: 'https://cdn.test/a.png' },
      { property: 'og:url', content: '//app.test/b' },
      { name: 'description', content: '/not-a-url' },
      { property: 'og:title', content: '/still-a-title' },
    ];
    const head = page(meta);
    expect(absolutizeHead(head, 'https://app.test/')).toBe(head);
  });

  it('returns the input when there is nothing to resolve', () => {
    expect(absolutizeHead(undefined, 'https://app.test/')).toBeUndefined();
    const head: HeadDescriptor = { title: 'Home' };
    expect(absolutizeHead(head, 'https://app.test/')).toBe(head);
  });

  it('keeps values relative without a request URL, such as during a prerender', () => {
    const head = page([{ property: 'og:image', content: '/og-image.jpg' }]);
    expect(absolutizeHead(head, undefined)).toBe(head);
  });

  it('leaves a malformed value exactly as the app wrote it', () => {
    const head = page([{ property: 'og:image', content: 'http://' }]);
    expect(absolutizeHead(head, 'https://app.test/')?.meta).toEqual(head.meta);
  });
});

describe('renderHeadToString', () => {
  it('renders title', () => {
    expect(renderHeadToString({ title: 'Hello' })).toBe('<title>Hello</title>');
  });

  it('escapes HTML in title', () => {
    expect(renderHeadToString({ title: '<script>alert("xss")</script>' })).toBe(
      '<title>&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;</title>',
    );
  });

  it('renders meta tags', () => {
    const html = renderHeadToString({
      meta: [
        // oxlint-disable-next-line unicorn/text-encoding-identifier-case -- HTML declares the canonical UTF-8 encoding label.
        { charset: 'utf-8' },
        { name: 'description', content: 'A page' },
        { property: 'og:title', content: 'Title' },
      ],
    });
    expect(html).toContain('<meta charset="utf-8">');
    expect(html).toContain('<meta name="description" content="A page">');
    expect(html).toContain('<meta property="og:title" content="Title">');
  });

  it('renders link tags', () => {
    const html = renderHeadToString({
      link: [{ rel: 'stylesheet', href: '/style.css' }],
    });
    expect(html).toBe('<link rel="stylesheet" href="/style.css">');
  });

  it('renders script with src', () => {
    const html = renderHeadToString({
      script: [{ src: '/app.js', defer: 'defer' }],
    });
    expect(html).toBe('<script src="/app.js" defer="defer"></script>');
  });

  it('renders inline script', () => {
    const html = renderHeadToString({
      script: [{ innerHTML: "console.log('hello')" }],
    });
    expect(html).toBe("<script>console.log('hello')</script>");
  });

  it('renders combined head', () => {
    const html = renderHeadToString({
      title: 'Test',
      meta: [{ name: 'viewport', content: 'width=device-width' }],
    });
    expect(html).toContain('<title>Test</title>');
    expect(html).toContain('<meta name="viewport" content="width=device-width">');
  });

  it('returns empty string for empty descriptor', () => {
    expect(renderHeadToString({})).toBe('');
  });
});

describe('renderHtmlAttrs', () => {
  it('returns empty string when no htmlAttrs', () => {
    expect(renderHtmlAttrs({})).toBe('');
  });

  it('returns attribute string with leading space', () => {
    expect(renderHtmlAttrs({ htmlAttrs: { lang: 'en' } })).toBe(' lang="en"');
  });

  it('renders multiple attributes', () => {
    const result = renderHtmlAttrs({ htmlAttrs: { lang: 'en', dir: 'ltr' } });
    expect(result).toContain('lang="en"');
    expect(result).toContain('dir="ltr"');
    expect(result).toMatch(/^ /); // leading space
  });

  it('escapes attribute values', () => {
    expect(renderHtmlAttrs({ htmlAttrs: { 'data-x': '"quoted"' } })).toBe(
      ' data-x="&quot;quoted&quot;"',
    );
  });
});

describe('renderBodyAttrs', () => {
  it('returns empty string when no bodyAttrs', () => {
    expect(renderBodyAttrs({})).toBe('');
  });

  it('returns attribute string with leading space', () => {
    expect(renderBodyAttrs({ bodyAttrs: { class: 'dark' } })).toBe(' class="dark"');
  });
});
