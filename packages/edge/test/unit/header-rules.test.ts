import { expect, it } from 'vite-plus/test';
import { allowsHeaderRule, applyHeaderRules } from '../../src/index.ts';

it.each([
  [undefined, 'public, max-age=60', true],
  ['public, max-age=5', 'public, max-age=60', true],
  // It names one header, which caches leave out.
  ['private="Set-Cookie"', 'public, max-age=60', true],
  ['private', 'public, max-age=60', false],
  ['Private, max-age=60', 'max-age=60', false],
  ['private, no-store', 'private', false],
  ['private', 'private, max-age=60', true],
  ['private', 'no-store', true],
  ['no-store', 'no-store, max-age=0', true],
])('on an answer with %j, a rule for %j applies: %j', (own, rule, applies) => {
  const answer = new Headers(own === undefined ? {} : { 'Cache-Control': own });
  expect(allowsHeaderRule(answer, 'Cache-Control', rule)).toBe(applies);
  expect(allowsHeaderRule(answer, 'cdn-cache-control', rule)).toBe(applies);
  expect(allowsHeaderRule(answer, 'X-Rule', rule)).toBe(true);
});

it('keeps the policy of the answer when several rules match', () => {
  const rules = [
    {
      pattern: '/*',
      headers: [
        ['Cache-Control', 'public, max-age=60'],
        ['CDN-Cache-Control', 'public, max-age=60'],
        ['Expires', 'Thu, 01 Jan 2099 00:00:00 GMT'],
        ['X-Rule', 'all'],
      ] as Array<[string, string]>,
    },
    { pattern: '/a', headers: [['Cache-Control', 'public']] as Array<[string, string]> },
  ];
  const own = () => new Response('', { headers: { 'Cache-Control': 'no-store' } });
  const kept = applyHeaderRules(own(), '/a', rules, { keepsCacheLimits: true });
  expect([...kept.headers]).toEqual([
    ['cache-control', 'no-store'],
    ['content-type', 'text/plain;charset=UTF-8'],
    ['x-rule', 'all'],
  ]);
  expect(applyHeaderRules(own(), '/a', rules).headers.get('Cache-Control')).toBe('public');
});
