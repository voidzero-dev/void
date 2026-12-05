import type { PagesClientContext } from 'void/pages-client';
import { registerNavigateTool } from './tools.ts';

/** Runs in the Pages client entry when the app uses `voidWebMcp()`. */
export default function startWebMcp(
  context: PagesClientContext,
  options: { navigate?: boolean } | null,
): void {
  if (options?.navigate !== false) {
    registerNavigateTool(context);
  }
}
