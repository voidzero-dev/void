import { describe, expect, it } from 'vite-plus/test';
import { deployTokenTtlSecondsForBuildMinutes } from '../../src/auth/deploy-token.ts';

describe('deployTokenTtlSecondsForBuildMinutes', () => {
  it('outlives the build timeout by five minutes', () => {
    expect(deployTokenTtlSecondsForBuildMinutes(20)).toBe(25 * 60);
  });

  it('caps an unlimited or oversized build at the hard maximum', () => {
    expect(deployTokenTtlSecondsForBuildMinutes(0)).toBe(65 * 60);
    expect(deployTokenTtlSecondsForBuildMinutes(600)).toBe(65 * 60);
  });
});
