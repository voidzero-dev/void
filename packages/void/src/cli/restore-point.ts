/** How to go back to a D1 bookmark saved before migrations. */
export function restorePointHint(restoreCommand: string): string {
  return `To undo these migrations, restore this point (discards every later write):\n  ${restoreCommand}`;
}
