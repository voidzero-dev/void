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
  const routes = ['/api/notifications', '/api/notifications/:id/read', '/files/:path{.+}'];

  it('matches a route file pattern and returns it', () => {
    expect(matchAppCallRoute(routes, '/api/notifications')).toBe('/api/notifications');
    expect(matchAppCallRoute(routes, '/api/notifications/42/read')).toBe(
      '/api/notifications/:id/read',
    );
    expect(matchAppCallRoute(routes, '/files/a/b.png')).toBe('/files/:path{.+}');
  });

  it('refuses paths outside the listed routes', () => {
    expect(matchAppCallRoute(routes, '/api/notifications/42')).toBeNull();
    expect(matchAppCallRoute(routes, '/api/notifications/')).toBeNull();
    expect(matchAppCallRoute(routes, '/api/admin')).toBeNull();
    expect(matchAppCallRoute([], '/api/notifications')).toBeNull();
  });

  it('keeps a parameter to one segment', () => {
    expect(matchAppCallRoute(routes, '/api/notifications/1/2/read')).toBeNull();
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
