/**
 * Intrinsic dimensions of a PNG, JPEG, GIF or WebP file, read from its header
 * the way the `image-size` package (used by Next.js static image imports)
 * reads them. Pure: takes the file's bytes and never decodes pixels.
 */

export type ImageSize = { width: number; height: number };

const textDecoder = new TextDecoder();

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return end <= bytes.length ? textDecoder.decode(bytes.subarray(start, end)) : '';
}

function u16be(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

function u16le(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function u24le(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
}

function u32be(bytes: Uint8Array, offset: number): number {
  return bytes[offset] * 2 ** 24 + bytes[offset + 1] * 2 ** 16 + u16be(bytes, offset + 2);
}

function has(bytes: Uint8Array, length: number): boolean {
  return bytes.length >= length;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function readPng(bytes: Uint8Array): ImageSize | undefined {
  if (!has(bytes, 24) || !PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) {
    return undefined;
  }
  // Apple's CgBI PNGs put a CgBI chunk before IHDR.
  const ihdr = ascii(bytes, 12, 16) === 'CgBI' ? 28 : 12;
  if (ascii(bytes, ihdr, ihdr + 4) !== 'IHDR' || !has(bytes, ihdr + 12)) {
    return undefined;
  }
  return { width: u32be(bytes, ihdr + 4), height: u32be(bytes, ihdr + 8) };
}

/** SOF0-SOF15 except DHT (C4), JPG (C8) and DAC (CC). */
function isStartOfFrame(marker: number): boolean {
  return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function readJpeg(bytes: Uint8Array): ImageSize | undefined {
  if (!has(bytes, 4) || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return undefined;
  }
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      // Skip padding between segments.
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      // Fill byte before a marker.
      offset += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      // Markers without a length.
      offset += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) {
      // End of image or start of scan before any frame header.
      return undefined;
    }
    const length = u16be(bytes, offset + 2);
    if (length < 2) {
      return undefined;
    }
    if (isStartOfFrame(marker)) {
      if (!has(bytes, offset + 9)) {
        return undefined;
      }
      // EXIF orientation is not applied, as in `image-size` (Next.js).
      return { height: u16be(bytes, offset + 5), width: u16be(bytes, offset + 7) };
    }
    offset += 2 + length;
  }
  return undefined;
}

function readGif(bytes: Uint8Array): ImageSize | undefined {
  const signature = ascii(bytes, 0, 6);
  if ((signature !== 'GIF87a' && signature !== 'GIF89a') || !has(bytes, 10)) {
    return undefined;
  }
  return { width: u16le(bytes, 6), height: u16le(bytes, 8) };
}

function readWebp(bytes: Uint8Array): ImageSize | undefined {
  if (ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 12) !== 'WEBP' || !has(bytes, 30)) {
    return undefined;
  }
  const chunk = ascii(bytes, 12, 16);
  if (chunk === 'VP8X') {
    // Canvas size, stored minus one.
    return { width: 1 + u24le(bytes, 24), height: 1 + u24le(bytes, 27) };
  }
  if (chunk === 'VP8 ') {
    // Key frame start code, then 14-bit dimensions.
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
      return undefined;
    }
    return { width: u16le(bytes, 26) & 0x3f_ff, height: u16le(bytes, 28) & 0x3f_ff };
  }
  if (chunk === 'VP8L') {
    if (bytes[20] !== 0x2f) {
      return undefined;
    }
    const b1 = bytes[21];
    const b2 = bytes[22];
    const b3 = bytes[23];
    const b4 = bytes[24];
    return {
      width: 1 + (((b2 & 0x3f) << 8) | b1),
      height: 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | ((b2 & 0xc0) >> 6)),
    };
  }
  return undefined;
}

const READERS = [readPng, readJpeg, readGif, readWebp];

function isDimension(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

/** The width and height stored in an image's header, or `undefined` for other or malformed files. */
export function readImageSize(bytes: Uint8Array): ImageSize | undefined {
  for (const read of READERS) {
    const size = read(bytes);
    if (size) {
      return isDimension(size.width) && isDimension(size.height) ? size : undefined;
    }
  }
  return undefined;
}
