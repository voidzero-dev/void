import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vite-plus/test';
import { readImageSize } from '../../src/image-size.ts';
import type { ImageSize } from '../../src/image-size.ts';

const fixture = (name: string) =>
  new Uint8Array(readFileSync(new URL(`../fixtures/images/${name}`, import.meta.url)));

const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0));
const u16be = (value: number) => [value >> 8, value & 0xff];
const u16le = (value: number) => [value & 0xff, value >> 8];
const u24le = (value: number) => [value & 0xff, (value >> 8) & 0xff, value >> 16];
const u32be = (value: number) => [...u16be(value >>> 16), ...u16be(value & 0xff_ff)];
const u32le = (value: number) => [...u16le(value & 0xff_ff), ...u16le(value >>> 16)];
const bytes = (...parts: Array<Array<number> | string>) =>
  new Uint8Array(parts.flatMap((part) => (typeof part === 'string' ? ascii(part) : part)));

/** Apple CgBI PNG: a CgBI chunk before IHDR. */
const cgbiPng = bytes(
  [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  u32be(4),
  'CgBI',
  [0x50, 0x00, 0x20, 0x06],
  [0, 0, 0, 0],
  u32be(13),
  'IHDR',
  u32be(57),
  u32be(114),
  [8, 6, 0, 0, 0],
);

/** Progressive JPEG: an APP1 segment, a padding byte, a fill byte, DQT, then SOF2. */
const progressiveJpeg = bytes(
  [0xff, 0xd8],
  [0xff, 0xe1],
  u16be(8),
  'Exif',
  [0, 0],
  [0x00],
  [0xff, 0xff, 0xdb],
  u16be(4),
  [0, 0],
  [0xff, 0xc2],
  u16be(17),
  [8],
  u16be(300),
  u16be(400),
  [3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1],
);

const lossless = (width: number, height: number) => {
  const w = width - 1;
  const h = height - 1;
  return bytes(
    'RIFF',
    u32le(26),
    'WEBPVP8L',
    u32le(5),
    [0x2f, w & 0xff, ((w >> 8) & 0x3f) | ((h & 0x3) << 6), (h >> 2) & 0xff, (h >> 10) & 0x0f],
    [0, 0, 0, 0, 0],
  );
};

const extended = (width: number, height: number) =>
  bytes(
    'RIFF',
    u32le(22),
    'WEBPVP8X',
    u32le(10),
    [0x10, 0, 0, 0],
    u24le(width - 1),
    u24le(height - 1),
  );

describe('readImageSize', () => {
  it.each<[string, Uint8Array, ImageSize]>([
    ['PNG', fixture('test.png'), { width: 100, height: 50 }],
    ['APNG', fixture('animated.png'), { width: 4, height: 4 }],
    ['CgBI PNG', cgbiPng, { width: 57, height: 114 }],
    ['baseline JPEG', fixture('test.jpg'), { width: 100, height: 50 }],
    ['progressive JPEG after padding and fill bytes', progressiveJpeg, { width: 400, height: 300 }],
    ['GIF89a', fixture('test.gif'), { width: 100, height: 50 }],
    ['GIF87a', bytes('GIF87a', u16le(7), u16le(3), [0, 0, 0]), { width: 7, height: 3 }],
    ['WebP VP8', fixture('test.webp'), { width: 100, height: 50 }],
    ['WebP VP8X', fixture('animated.webp'), { width: 8, height: 8 }],
    ['WebP VP8X 16k', extended(16_383, 9000), { width: 16_383, height: 9000 }],
    ['WebP VP8L', lossless(400, 300), { width: 400, height: 300 }],
    ['WebP VP8L max', lossless(16_384, 1), { width: 16_384, height: 1 }],
  ])('reads %s', (_name, input, expected) => {
    expect(readImageSize(input)).toEqual(expected);
  });

  it.each<[string, Uint8Array]>([
    ['AVIF', fixture('test.avif')],
    ['TIFF', fixture('test.tiff')],
    ['SVG', bytes('<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"></svg>')],
    ['a truncated PNG', fixture('test.png').subarray(0, 20)],
    [
      'a JPEG whose scan starts before a frame header',
      bytes([0xff, 0xd8], [0xff, 0xda], u16be(8), [1, 1, 0, 0, 0x3f, 0]),
    ],
    ['a zero-size GIF', bytes('GIF89a', u16le(0), u16le(10), [0, 0, 0])],
    ['a WebP with an unknown chunk', bytes('RIFF', u32le(22), 'WEBPVP9 ', new Array(18).fill(0))],
    ['text', bytes('hello, world')],
    ['an empty file', new Uint8Array()],
  ])('returns undefined for %s', (_name, input) => {
    expect(readImageSize(input)).toBeUndefined();
  });
});
