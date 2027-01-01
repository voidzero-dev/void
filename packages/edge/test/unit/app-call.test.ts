import { describe, expect, it } from 'vite-plus/test';
import {
  appCallBindingName,
  appCallDevUrlVariable,
  decodePersonGrant,
  encodePersonGrant,
  matchAppCallRoute,
  readAppCallHeaders,
  setAppCallHeaders,
} from '../../src/app-call.ts';
import { VoidHeader } from '../../src/void-headers.ts';

describe('matchAppCallRoute', () => {
  // In the router's order: static before dynamic, catch-alls last.
  const routes = [
    { pattern: '/api/items/secret', methods: ['GET'], apps: [] },
    { pattern: '/api/notifications', methods: ['GET', 'POST'], apps: ['dashboard'] },
    { pattern: '/api/notifications/:id/read', methods: ['POST'], apps: ['dashboard'] },
    { pattern: '/api/items/:id', methods: ['GET', 'POST'], apps: ['dashboard'] },
    { pattern: '/files/admin', apps: [] },
    { pattern: '/files/:path{.+}', apps: ['dashboard', 'feeds'] },
  ];
  const match = (method: string, pathname: string, app = 'dashboard') =>
    matchAppCallRoute(routes, { method, pathname }, app);

  it('returns the pattern of the route that runs, when it grants the app', () => {
    expect(match('GET', '/api/notifications')).toBe('/api/notifications');
    expect(match('POST', '/api/notifications/42/read')).toBe('/api/notifications/:id/read');
    expect(match('GET', '/files/a/b.png', 'feeds')).toBe('/files/:path{.+}');
    expect(match('HEAD', '/api/items/7')).toBe('/api/items/:id');
  });

  it('refuses a route that runs ahead of a dynamic route granting the app', () => {
    expect(match('GET', '/api/items/secret')).toBeNull();
    expect(match('HEAD', '/api/items/secret')).toBeNull();
    expect(match('DELETE', '/files/admin')).toBeNull();
  });

  it('skips a route that does not answer the method, as the router does', () => {
    // secret.ts has no POST, so [id].ts runs it.
    expect(match('POST', '/api/items/secret')).toBe('/api/items/:id');
    expect(match('DELETE', '/api/items/7')).toBeNull();
  });

  it('refuses paths and apps outside the grants', () => {
    expect(match('GET', '/api/notifications/42')).toBeNull();
    expect(match('GET', '/api/notifications/')).toBeNull();
    expect(match('GET', '/api/notifications', 'feeds')).toBeNull();
    expect(match('POST', '/api/notifications/1/2/read')).toBeNull();
    expect(
      matchAppCallRoute([], { method: 'GET', pathname: '/api/notifications' }, 'dashboard'),
    ).toBeNull();
  });
});

describe('app call names', () => {
  it('derives binding and dev variable names', () => {
    expect(appCallBindingName('inbox')).toBe('__VOID_APP_INBOX');
    expect(appCallBindingName('feed-importer')).toBe('__VOID_APP_FEED_IMPORTER');
    expect(appCallDevUrlVariable('feedImporter')).toBe('VOID_APP_FEEDIMPORTER_URL');
  });
});

describe('app call headers', () => {
  it('round-trips a call for a person', () => {
    const headers = new Headers();
    const call = {
      target: 'prj_inbox',
      app: 'dashboard',
      depth: 2,
      person: { email: 'person@example.com', name: 'Zoë Q', sub: 'sub-1' },
    };
    setAppCallHeaders(headers, call);
    expect(headers.get(VoidHeader.CallerName.name)).toBe('Zo%C3%AB%20Q');
    expect(readAppCallHeaders(headers)).toEqual(call);
  });

  it('reads a call as the app alone', () => {
    const headers = new Headers();
    setAppCallHeaders(headers, { target: 't', app: 'a', depth: 1, person: null });
    expect(readAppCallHeaders(headers)).toEqual({ target: 't', app: 'a', depth: 1, person: null });
  });

  it('is null without the caller headers', () => {
    expect(readAppCallHeaders(new Headers())).toBeNull();
  });
});

describe('person grants', () => {
  const grant = {
    v: 1 as const,
    project: 'prj_dashboard',
    email: 'person@example.com',
    sub: null,
    name: 'Person',
    iat: 100,
    exp: 160,
  };

  it('decodes what it encodes', () => {
    const token = encodePersonGrant(grant, new Uint8Array([1, 2, 3]));
    const decoded = decodePersonGrant(token);
    expect(decoded?.grant).toEqual(grant);
    expect([...(decoded?.mac ?? [])]).toEqual([1, 2, 3]);
  });

  it('rejects malformed tokens', () => {
    expect(decodePersonGrant('')).toBeNull();
    expect(decodePersonGrant('a.b.c')).toBeNull();
    expect(decodePersonGrant('!!.AA')).toBeNull();
    const wrongVersion = encodePersonGrant({ ...grant, v: 2 } as never, new Uint8Array([1]));
    expect(decodePersonGrant(wrongVersion)).toBeNull();
  });
});
