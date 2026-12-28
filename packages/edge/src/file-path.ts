/** A file's name on disk as a URL path. */
export const encodeFilePath = (name: string): string =>
  name.split('/').map(encodeURIComponent).join('/');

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
