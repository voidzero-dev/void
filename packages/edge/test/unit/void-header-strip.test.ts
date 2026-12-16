import { describe, expect, it } from 'vite-plus/test';
import { PlatformHeader } from '../../src/platform-headers.ts';
import {
  checkVoidCredential,
  readVoidHeader,
  stripAtVoidEdge,
  takeVoidCredentials,
} from '../../src/void-header-strip.ts';
import { VoidHeader } from '../../src/void-headers.ts';

describe('readVoidHeader', () => {
  it('reads the name, then each legacy name', () => {
    const spec = { ...VoidHeader.ProjectAuth, legacy: ['x-void-dev-trigger'] };
    expect(readVoidHeader(new Headers({ 'x-void-dev-trigger': 'b' }), spec)).toBe('b');
    expect(
      readVoidHeader(new Headers({ 'x-void-internal': 'a', 'x-void-dev-trigger': 'b' }), spec),
    ).toBe('a');
    expect(readVoidHeader(new Headers(), spec)).toBeNull();
  });
});

describe('checkVoidCredential', () => {
  it('matches only the exact secret, and never an unset one', () => {
    const headers = new Headers({ 'x-void-internal': 'secret' });
    expect(checkVoidCredential(headers, VoidHeader.ProjectAuth, 'secret')).toBe(true);
    expect(checkVoidCredential(headers, VoidHeader.ProjectAuth, 'secreT')).toBe(false);
    expect(checkVoidCredential(headers, VoidHeader.ProjectAuth, 'secret2')).toBe(false);
    expect(checkVoidCredential(headers, VoidHeader.ProjectAuth, undefined)).toBe(false);
    expect(checkVoidCredential(headers, VoidHeader.ProjectAuth, '')).toBe(false);
    expect(checkVoidCredential(new Headers(), VoidHeader.ProjectAuth, 'secret')).toBe(false);
  });
});

describe('takeVoidCredentials', () => {
  it('checks credentials that share a wire name before it deletes any', () => {
    const headers = new Headers({ 'x-void-internal': 'cron', 'x-void-dev-trigger': 'dev' });
    const proven = takeVoidCredentials(headers, [
      [VoidHeader.ProjectAuth, 'project'],
      [VoidHeader.CronAuth, 'cron'],
      [VoidHeader.DevAuth, 'dev'],
    ]);
    expect(proven).toEqual(new Set([VoidHeader.CronAuth, VoidHeader.DevAuth]));
    expect([...headers.keys()]).toEqual([]);
  });

  it('deletes the planned name too', () => {
    const headers = new Headers({ 'X-Void-Auth-Project': 'x', accept: 'text/html' });
    takeVoidCredentials(headers, [[VoidHeader.ProjectAuth, 'x']]);
    expect([...headers.keys()]).toEqual(['accept']);
  });
});

describe('stripAtVoidEdge', () => {
  it('strips every credential, registered or under the credential prefix, from requests only', () => {
    const credentials = {
      'x-void-internal': 'a',
      'x-void-dev-trigger': 'b',
      'x-void-restart': 'c',
      'X-Void-Platform-Probe': 'd',
      'X-Void-Auth-Setup': 'e',
      'X-Void-Auth-Future': 'f',
      'X-Agent-Token': 'g',
    };
    const request = new Headers({ ...credentials, 'x-void-cli-version': '1', 'Void-Future': 'h' });
    expect(stripAtVoidEdge(request, 'request')).toBe(true);
    expect([...request.keys()]).toEqual(['x-void-cli-version']);

    const response = new Headers(credentials);
    expect(stripAtVoidEdge(response, 'response')).toBe(false);
    expect([...response.keys()]).toHaveLength(Object.keys(credentials).length);
  });

  it('leaves a platform credential for a reader that takes it first', () => {
    const headers = new Headers({ 'X-Void-Platform-Probe': 'probe' });
    expect(takeVoidCredentials(headers, [[PlatformHeader.ProbeAuth, 'probe']])).toEqual(
      new Set([PlatformHeader.ProbeAuth]),
    );
    expect(stripAtVoidEdge(headers, 'request')).toBe(false);
  });
});
