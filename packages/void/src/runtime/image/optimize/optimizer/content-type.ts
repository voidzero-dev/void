/**
 * Image content sniffing for `/_void/image`. The endpoint never trusts an
 * upstream `Content-Type`: it serves the JPEG, PNG, GIF, WebP, AVIF and
 * SVG sources it recognizes and rejects everything else. The animation
 * checks follow Next.js 16 (`is-animated`).
 */

export const AVIF = 'image/avif';
export const WEBP = 'image/webp';
export const PNG = 'image/png';
export const JPEG = 'image/jpeg';
export const GIF = 'image/gif';
export const SVG = 'image/svg+xml';

/** Types that may be animated; animated sources are served unchanged. */
export const ANIMATABLE_TYPES: ReadonlyArray<string> = [WEBP, PNG, GIF];

const EXTENSIONS: ReadonlyMap<string, string> = new Map([
  [AVIF, 'avif'],
  [WEBP, 'webp'],
  [PNG, 'png'],
  [JPEG, 'jpeg'],
  [GIF, 'gif'],
  [SVG, 'svg'],
]);

/** The file extension for a served image type, or `undefined` for an unknown type. */
export function getImageExtension(contentType: string): string | undefined {
  return EXTENSIONS.get(contentType);
}

/** Signature where `0` bytes are wildcards (box sizes and RIFF lengths). */
const startsWith = (bytes: Uint8Array, signature: ReadonlyArray<number>): boolean =>
  signature.every((byte, index) => !byte || bytes[index] === byte);

/** The opening `<svg>` tag of an SVG document. */
const SVG_ROOT = /<svg\s(?:[^>"']|"[^"]*"|'[^']*')*>/;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const text = new TextDecoder();

/** The image type of `bytes` from its magic bytes, or `null` when it is not a served image. */
export function detectContentType(bytes: Uint8Array): string | null {
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    return JPEG;
  }
  if (startsWith(bytes, PNG_SIGNATURE)) {
    return PNG;
  }
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) {
    return GIF;
  }
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])) {
    return WEBP;
  }
  if (startsWith(bytes, [0, 0, 0, 0, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66])) {
    return AVIF;
  }
  const head = text.decode(bytes.subarray(0, 1000));
  return head.startsWith('<?xml') || head.startsWith('<svg') || SVG_ROOT.test(head) ? SVG : null;
}

const readUInt32BE = (bytes: Uint8Array, offset: number): number =>
  bytes[offset] * 2 ** 24 +
  bytes[offset + 1] * 2 ** 16 +
  bytes[offset + 2] * 2 ** 8 +
  bytes[offset + 3];

const ascii = (bytes: Uint8Array, start: number, end: number): string =>
  String.fromCharCode(...bytes.subarray(start, end));

/** GIF data sub-blocks end with a zero-length block. */
function gifBlocksLength(bytes: Uint8Array, offset: number): number {
  let length = 0;
  while (bytes[offset + length]) {
    length += bytes[offset + length] + 1;
  }
  return length + 1;
}

function isAnimatedGif(bytes: Uint8Array): boolean {
  let hasColorTable = bytes[10] & 0x80;
  let colorTableSize = bytes[10] & 0x07;
  let offset = 6 + 7 + (hasColorTable ? 3 * 2 ** (colorTableSize + 1) : 0);
  let images = 0;
  while (images < 2 && offset < bytes.length) {
    switch (bytes[offset]) {
      case 0x2c:
        images += 1;
        hasColorTable = bytes[offset + 9] & 0x80;
        colorTableSize = bytes[offset + 9] & 0x07;
        offset += 10 + (hasColorTable ? 3 * 2 ** (colorTableSize + 1) : 0);
        offset += gifBlocksLength(bytes, offset + 1) + 1;
        break;
      case 0x21:
        offset += 2;
        offset += gifBlocksLength(bytes, offset);
        break;
      default:
        // The trailer (0x3b) or anything unexpected ends the scan.
        offset = bytes.length;
    }
  }
  return images > 1;
}

function isAnimatedPng(bytes: Uint8Array): boolean {
  let hasAnimationControl = false;
  let hasDefaultImage = false;
  let hasFrameData = false;
  let previous: string | null = null;
  let offset = 8;
  // A truncated chunk header ends the scan (is-animated throws a RangeError there).
  while (offset + 8 <= bytes.length) {
    const length = readUInt32BE(bytes, offset);
    const type = ascii(bytes, offset + 4, offset + 8);
    switch (type) {
      case 'acTL':
        hasAnimationControl = true;
        break;
      case 'IDAT':
        if (!hasAnimationControl || (previous !== 'fcTL' && previous !== 'IDAT')) {
          return false;
        }
        hasDefaultImage = true;
        break;
      case 'fdAT':
        if (!hasDefaultImage || (previous !== 'fcTL' && previous !== 'fdAT')) {
          return false;
        }
        hasFrameData = true;
        break;
    }
    previous = type;
    offset += 4 + 4 + length + 4;
  }
  return hasAnimationControl && hasDefaultImage && hasFrameData;
}

/**
 * An animated WebP uses the extended format: a `VP8X` first chunk whose flags
 * byte has the animation bit set. `is-animated` scans the whole file for an
 * `ANIM` chunk instead, which costs a Worker's CPU budget on large sources.
 */
function isAnimatedWebp(bytes: Uint8Array): boolean {
  return ascii(bytes, 12, 16) === 'VP8X' && (bytes[20] & 0x02) !== 0;
}

/**
 * Whether a GIF has more than one image, a PNG is an APNG with frame data,
 * or a WebP declares animation (`is-animated` rules).
 */
export function isAnimated(bytes: Uint8Array): boolean {
  if (ascii(bytes, 0, 3) === 'GIF') {
    return isAnimatedGif(bytes);
  }
  if (startsWith(bytes, PNG_SIGNATURE)) {
    return isAnimatedPng(bytes);
  }
  if (ascii(bytes, 8, 12) === 'WEBP') {
    return isAnimatedWebp(bytes);
  }
  return false;
}
