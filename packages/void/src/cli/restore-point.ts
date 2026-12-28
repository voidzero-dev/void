import { log, printNextStep } from './output.ts';

/** How to go back to a D1 bookmark saved before migrations. */
export function restorePointHint(restoreCommand: string): string {
  return `To undo these migrations, restore this point (discards every later write):\n  ${restoreCommand}`;
}

/** Name the bookmark that was saved before `applying`, such as "2 migrations". */
export function printRestorePoint(applying: string, restoreCommand: string): void {
  log.info(`Saved a D1 restore point before applying ${applying}.`);
  printNextStep(restorePointHint(restoreCommand), { wrap: false });
}
