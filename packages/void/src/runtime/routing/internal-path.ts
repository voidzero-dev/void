export function isVoidInternalPath(pathname: string): boolean {
  return pathname === '/__void' || pathname.startsWith('/__void/');
}
