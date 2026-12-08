import { describe, expect, it } from 'vite-plus/test';
import { validateConfig } from '../../src/config.ts';
import {
  resolveBrowserRemoteMode,
  shouldUseRemoteBrowser,
} from '../../src/shared/browser-remote.ts';

describe('browser.remote config validation', () => {
  it.each(['always', 'build', 'deploy', 'never'] as const)(
    'accepts browser.remote = %s',
    (mode) => {
      expect(validateConfig({ browser: { remote: mode } })).toEqual({
        browser: { remote: mode },
      });
    },
  );

  it('rejects invalid browser.remote values and unknown keys', () => {
    expect(() => validateConfig({ browser: 'always' })).toThrow('"browser"');
    expect(() => validateConfig({ browser: { remote: 'sometimes' } })).toThrow('"browser.remote"');
    expect(() => validateConfig({ browser: { unknown: true } })).toThrow(
      "Unknown key 'browser.unknown'",
    );
  });
});

describe('resolveBrowserRemoteMode & shouldUseRemoteBrowser', () => {
  it('defaults to "build" and respects env > config > legacy cloudflare.browser.remote precedence', () => {
    expect(resolveBrowserRemoteMode(undefined, undefined, {})).toBe('build');
    expect(resolveBrowserRemoteMode(undefined, true, {})).toBe('always');
    expect(resolveBrowserRemoteMode(undefined, false, {})).toBe('never');
    expect(resolveBrowserRemoteMode('deploy', true, {})).toBe('deploy');
    expect(resolveBrowserRemoteMode('always', true, { VOID_BROWSER_REMOTE: 'never' })).toBe(
      'never',
    );
    expect(() =>
      resolveBrowserRemoteMode('build', undefined, { VOID_BROWSER_REMOTE: 'bogus' }),
    ).toThrow('VOID_BROWSER_REMOTE');
  });

  it('evaluates phases accurately for every mode', () => {
    expect(shouldUseRemoteBrowser('always', 'dev')).toBe(true);
    expect(shouldUseRemoteBrowser('always', 'build')).toBe(true);
    expect(shouldUseRemoteBrowser('always', 'deploy')).toBe(true);

    expect(shouldUseRemoteBrowser('build', 'dev')).toBe(false);
    expect(shouldUseRemoteBrowser('build', 'build')).toBe(true);
    expect(shouldUseRemoteBrowser('build', 'deploy')).toBe(true);

    expect(shouldUseRemoteBrowser('deploy', 'dev')).toBe(false);
    expect(shouldUseRemoteBrowser('deploy', 'build')).toBe(false);
    expect(shouldUseRemoteBrowser('deploy', 'deploy')).toBe(true);

    expect(shouldUseRemoteBrowser('never', 'dev')).toBe(false);
    expect(shouldUseRemoteBrowser('never', 'build')).toBe(false);
    expect(shouldUseRemoteBrowser('never', 'deploy')).toBe(false);
  });
});
