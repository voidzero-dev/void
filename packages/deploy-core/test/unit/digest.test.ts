import { describe, expect, it } from 'vite-plus/test';
import { hex, sha256Hex } from '../../src/digest.ts';

describe('sha256Hex', () => {
  it('hashes text and bytes to lowercase hex', async () => {
    const abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    expect(await sha256Hex('abc')).toBe(abc);
    expect(await sha256Hex(new TextEncoder().encode('abc'))).toBe(abc);
  });

  it('pads single-digit bytes', () => {
    expect(hex(new Uint8Array([0, 15, 255]))).toBe('000fff');
  });
});
