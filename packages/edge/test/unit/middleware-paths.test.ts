import { describe, expect, it } from 'vite-plus/test';
import { anyMiddlewareMatcher, middlewarePathMatcher } from '../../src/index.ts';

describe('middlewarePathMatcher', () => {
  it('leaves out a path and a folder, whatever the order', () => {
    for (const paths of [
      ['/**', '!/assets/**', '!/health'],
      ['!/health', '!/assets/**', '/**'],
    ]) {
      const covers = middlewarePathMatcher(paths);
      for (const path of ['/assets/a.js', '/assets/sub/a.js', '/assets', '/health']) {
        expect(covers(path), path).toBe(false);
      }
      for (const path of ['/', '/account', '/assets-old/a.js', '/health/', '/health/deep']) {
        expect(covers(path), path).toBe(true);
      }
    }
  });

  // Whoever leaves out a folder must not open anything else.
  it.each([
    '/Assets/a.js',
    '/ASSETS/a.js',
    '//assets/a.js',
    '/assets//a.js',
    '/assets/%2e%2e/account',
    '/assets/..%2faccount',
    '/assets/..%2Faccount',
    '/assets/..%5Caccount',
    String.raw`/assets/..\account`,
    '/assets/../account',
    '/assets%2Fa.js',
    '/assets/%252e%252e%252faccount',
    '/assets/%2561.js',
    '/assets/./a.js',
    '/assets/%E0%A4%A',
  ])('covers %s, which can be read in more than one way', (path) => {
    expect(middlewarePathMatcher(['/**', '!/assets/**'])(path)).toBe(true);
  });

  it('leaves out a name with an encoded character that can only be read in one way', () => {
    const covers = middlewarePathMatcher(['/**', '!/my files/**', '!/ü.txt']);
    expect(covers('/my%20files/a%20b.js')).toBe(false);
    expect(covers('/my files/a b.js')).toBe(false);
    expect(covers('/%C3%BC.txt')).toBe(false);
  });

  it('leaves out paths of its own file only', () => {
    const covers = anyMiddlewareMatcher([['/**', '!/assets/**'], ['/assets/private/**']]);
    expect(covers('/assets/a.js')).toBe(false);
    expect(covers('/assets/private/a.js')).toBe(true);
    expect(anyMiddlewareMatcher([])('/')).toBe(false);
  });
});
