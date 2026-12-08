/**
 * Canonicalize a request pathname before evaluating middleware `matcher` globs so
 * dot-segments and percent-encoded variants cannot bypass or spoof path checks.
 */
export function canonicalMiddlewarePathname(pathname: string): string {
  const segments = pathname.split('/');
  const resolved: Array<string> = [];

  for (const raw of segments) {
    let decoded = raw;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      /* Preserve malformed sequences as literal text. */
    }
    if (decoded === '' || decoded === '.') {
      continue;
    }
    if (decoded === '..') {
      resolved.pop();
      continue;
    }
    if (decoded.includes('/')) {
      for (const part of decoded.split('/')) {
        if (!part || part === '.') {
          continue;
        }
        if (part === '..') {
          resolved.pop();
        } else {
          resolved.push(part);
        }
      }
      continue;
    }
    resolved.push(decoded);
  }

  return `/${resolved.join('/')}`;
}

function splitSegments(pathname: string): Array<string> {
  return pathname.split('/').filter((segment) => segment.length > 0);
}

function matchSingleSegment(patternSegment: string, pathSegment: string): boolean {
  if (patternSegment === '*') {
    return true;
  }
  if (!patternSegment.includes('*')) {
    return patternSegment === pathSegment;
  }
  const parts = patternSegment.split('*');
  let cursor = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === '') {
      continue;
    }
    if (i === 0) {
      if (!pathSegment.startsWith(part)) {
        return false;
      }
      cursor = part.length;
    } else if (i === parts.length - 1) {
      return pathSegment.indexOf(part, cursor) !== -1 && pathSegment.endsWith(part);
    } else {
      const found = pathSegment.indexOf(part, cursor);
      if (found === -1) {
        return false;
      }
      cursor = found + part.length;
    }
  }
  return true;
}

/**
 * Match a normalized request pathname against a single positive glob pattern
 * (e.g. `/admin`, `/admin/*`, `/admin/**`, `/**`).
 */
export function matchMiddlewareGlob(pattern: string, pathname: string): boolean {
  const canonicalPath = canonicalMiddlewarePathname(pathname);
  const patternSegments = splitSegments(pattern);
  const pathSegments = splitSegments(canonicalPath);

  const matchAt = (pIndex: number, sIndex: number): boolean => {
    while (pIndex < patternSegments.length) {
      const token = patternSegments[pIndex];
      if (token === '**') {
        while (pIndex + 1 < patternSegments.length && patternSegments[pIndex + 1] === '**') {
          pIndex += 1;
        }
        if (pIndex === patternSegments.length - 1) {
          return true;
        }
        for (let skip = sIndex; skip <= pathSegments.length; skip++) {
          if (matchAt(pIndex + 1, skip)) {
            return true;
          }
        }
        return false;
      }
      if (sIndex >= pathSegments.length || !matchSingleSegment(token, pathSegments[sIndex])) {
        return false;
      }
      pIndex += 1;
      sIndex += 1;
    }
    return sIndex === pathSegments.length;
  };

  return matchAt(0, 0);
}

/**
 * Evaluate a list of positive and `!`-negated matcher patterns against a request pathname.
 * Positive patterns act as inclusions; any matching `!` pattern excludes the path.
 */
export function matchesMiddlewareMatcher(
  matcher: ReadonlyArray<string>,
  pathname: string,
): boolean {
  if (matcher.length === 0) {
    return true;
  }
  const canonicalPath = canonicalMiddlewarePathname(pathname);
  const positive: Array<string> = [];
  const negative: Array<string> = [];

  for (const rule of matcher) {
    if (rule.startsWith('!')) {
      negative.push(rule.slice(1));
    } else {
      positive.push(rule);
    }
  }

  const included =
    positive.length === 0 ||
    positive.some((pattern) => matchMiddlewareGlob(pattern, canonicalPath));
  if (!included) {
    return false;
  }
  return !negative.some((pattern) => matchMiddlewareGlob(pattern, canonicalPath));
}
