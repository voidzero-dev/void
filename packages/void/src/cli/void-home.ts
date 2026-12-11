import { homedir } from 'node:os';
import { join } from 'pathslash';

/** The folder for the CLI's own state: login config, platform registry, logs and timings. */
export function voidHomeDirectory(): string {
  return join(homedir(), '.void');
}
