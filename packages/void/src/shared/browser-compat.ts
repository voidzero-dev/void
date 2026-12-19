const BROWSER_QUICK_ACTIONS_DATE = '2026-03-24';
export const DEFAULT_WORKER_COMPAT_DATE = '2026-03-24';

export function assertBrowserCompatibility(date: string): void {
  if (date < BROWSER_QUICK_ACTIONS_DATE) {
    throw new Error(
      `void/image: Set worker.compatibility_date in void.config.ts to ${BROWSER_QUICK_ACTIONS_DATE} or later to use Browser Run Quick Actions.`,
    );
  }
}

const AI_SEARCH_DATE = '2026-03-27';

export function assertAiSearchCompatibility(date: string): void {
  if (date < AI_SEARCH_DATE) {
    throw new Error(
      `Set worker.compatibility_date in void.config.ts to ${AI_SEARCH_DATE} or later to use cloudflare.ai_search_namespaces.`,
    );
  }
}
