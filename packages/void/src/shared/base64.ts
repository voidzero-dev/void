export function bytesToBase64(bytes: Uint8Array & { toBase64?: () => string }): string {
  // Node 24 and older browsers have no `toBase64`.
  if (bytes.toBase64) {
    return bytes.toBase64();
  }
  let binary = '';
  // Chunked to stay under the call-argument limit.
  const chunkSize = 0x80_00;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/** Throws on invalid input. */
export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}
