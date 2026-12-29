/** The computers someone approved. A real app checks a signature against a stored key. */
export function checkComputer(request: Request): { id: string } | null {
  const id = request.headers.get('x-computer-key')?.replace(/^key-of-/, '');
  return id ? { id } : null;
}
