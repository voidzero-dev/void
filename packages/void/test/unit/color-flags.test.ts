import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { takeColorFlags } from '../../src/cli/color-flags.ts';

afterEach(() => {
  vi.unstubAllEnvs();
});

function clearColorEnv(): void {
  vi.stubEnv('NO_COLOR', undefined);
  vi.stubEnv('FORCE_COLOR', undefined);
}

describe('color flags', () => {
  it('removes --no-color before commands parse, and turns color off for child processes', () => {
    clearColorEnv();
    vi.stubEnv('FORCE_COLOR', '1');

    expect(takeColorFlags(['deploy', '--no-color', '--project', 'blog'])).toEqual([
      'deploy',
      '--project',
      'blog',
    ]);
    expect(process.env.NO_COLOR).toBe('1');
    expect(process.env.FORCE_COLOR).toBeUndefined();
  });

  it('removes --color and turns color on for child processes', () => {
    clearColorEnv();

    expect(takeColorFlags(['deploy', '--color'])).toEqual(['deploy']);
    expect(process.env.FORCE_COLOR).toBe('1');
  });

  it('lets NO_COLOR win over --color, as picocolors does', () => {
    clearColorEnv();
    vi.stubEnv('NO_COLOR', '1');

    expect(takeColorFlags(['deploy', '--color'])).toEqual(['deploy']);
    expect(process.env.FORCE_COLOR).toBeUndefined();
  });

  it('leaves the arguments after -- for the program they belong to', () => {
    clearColorEnv();

    expect(takeColorFlags(['db', 'execute', '--', '--no-color'])).toEqual([
      'db',
      'execute',
      '--',
      '--no-color',
    ]);
    expect(process.env.NO_COLOR).toBeUndefined();
  });
});
