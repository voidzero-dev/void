import { describe, expect, it } from 'vite-plus/test';
import { PlatformHeader } from '../../src/platform-headers.ts';
import {
  checkVoidCredential,
  readVoidHeader,
  stripAtVoidEdge,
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

  it('rejects a prefix, an extension and an empty value of the secret', () => {
    const check = (presented: string) =>
      checkVoidCredential(
        new Headers({ 'x-void-internal': presented }),
        VoidHeader.CronAuth,
        'abcabc',
      );
    // Wrapping around the secret must not let a repetition of it match.
    expect(['abc', 'abcabcabc', 'abcab', ''].map(check)).toEqual([false, false, false, false]);
    expect(check('abcabc')).toBe(true);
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
    };
    const request = new Headers({ ...credentials, 'x-void-cli-version': '1', 'Void-Future': 'h' });
    expect(stripAtVoidEdge(request, 'request')).toBe(true);
    expect([...request.keys()]).toEqual(['x-void-cli-version']);

    const response = new Headers(credentials);
    expect(stripAtVoidEdge(response, 'response')).toBe(false);
    expect([...response.keys()]).toHaveLength(Object.keys(credentials).length);
  });

  it('leaves a credential under another prefix, which an app may use as its own header', () => {
    // Only the API reads `X-Agent-Token`, and no app edge stands in front of the API.
    const headers = new Headers({ [PlatformHeader.AgentToken.name]: 'app' });
    expect(stripAtVoidEdge(headers, 'request')).toBe(false);
    expect(headers.get(PlatformHeader.AgentToken.name)).toBe('app');
  });
});
