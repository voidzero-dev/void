export function isVoidInternalPath(pathname: string): boolean {
  return pathname === '/__void' || pathname.startsWith('/__void/');
}

/**
 * Match `/__void` and `/__void/*` in both raw and percent-decoded forms so
 * static-asset fallbacks never expose internal files (such as prerendered
 * route manifests or bodies) even through over-encoded URLs like
 * `/%5F%5Fvoid/prerendered.json` or `/__void%2Fprerendered.json`.
 */
export function isInternalAssetPath(pathname: string): boolean {
  if (isVoidInternalPath(pathname)) {
    return true;
  }
  try {
    return isVoidInternalPath(decodeURIComponent(pathname));
  } catch {
    return false;
  }
}
