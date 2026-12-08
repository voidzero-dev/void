export function isVoidInternalPath(pathname: string): boolean {
  return pathname === '/__void' || pathname.startsWith('/__void/');
}

function collapseSlashes(pathname: string): string {
  return pathname.replaceAll(/\/{2,}/g, '/');
}

/**
 * Match `/__void` and `/__void/*` in both raw and percent-decoded forms
 * (collapsing repeated slashes) so static-asset fallbacks never expose or
 * redirect-probe internal files (such as prerendered route manifests or
 * bodies) via URLs like `/%5F%5Fvoid/prerendered.json`,
 * `/__void%2Fprerendered.json`, `//__void/prerendered.json`, or
 * `/%2f__void/prerendered.json`.
 */
export function isInternalAssetPath(pathname: string): boolean {
  if (isVoidInternalPath(collapseSlashes(pathname))) {
    return true;
  }
  try {
    return isVoidInternalPath(collapseSlashes(decodeURIComponent(pathname)));
  } catch {
    return false;
  }
}
