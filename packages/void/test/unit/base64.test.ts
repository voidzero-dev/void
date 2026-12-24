import { describe, expect, it, vi } from 'vite-plus/test';
import { bytesToBase64 } from '../../src/shared/base64.ts';

describe('bytesToBase64', () => {
  it.each([0, 1, 2, 3, 0x80_00 + 5])(
    'gives the same text natively and by hand for %i bytes',
    (size) => {
      const bytes = Uint8Array.from({ length: size }, (_, index) => index % 256);
      const expected = btoa(String.fromCharCode(...bytes));
      const toBase64 = vi.fn(() => expected);
      expect(bytesToBase64(Object.assign(bytes.slice(), { toBase64 }))).toBe(expected);
      expect(toBase64).toHaveBeenCalledOnce();
      expect(bytesToBase64(Object.assign(bytes.slice(), { toBase64: undefined }))).toBe(expected);
    },
  );
});
