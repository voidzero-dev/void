/** A request's path as its file is named on disk, decoded one segment at a time as Cloudflare does. */
export function decodeFilePath(pathname: string): string {
  if (!pathname.includes('%')) {
    return pathname;
  }
  return pathname
    .split('/')
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join('/');
}
