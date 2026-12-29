/**
 * Ends a response whose body isn't needed. `cancel()` rejects if the connection closed before the
 * end of the body, which must not fail the command.
 */
export function discardResponse(response: Response): void {
  void response.body?.cancel().catch(() => {});
}
