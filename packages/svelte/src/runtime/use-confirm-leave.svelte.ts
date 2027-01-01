import { onMount, untrack } from 'svelte';
import { createLeaveGuard } from 'void/pages-client';
import type { LeaveConfirmation } from 'void/pages-client';

/**
 * Ask before the visitor leaves this page with unsaved changes. Pass a getter. Show your
 * question while `asking` is true, then call `leave()` or `stay()`. It covers links,
 * `router.visit()`, Back and Forward. Closing or reloading the tab shows the browser's own
 * prompt instead.
 */
export function useConfirmLeave(hasChanges: () => boolean): LeaveConfirmation {
  const guard = createLeaveGuard(() => untrack(hasChanges));
  let asking = $state(false);
  guard.subscribe(() => {
    asking = guard.isAsking();
  });
  onMount(() => {
    guard.mount();
    return guard.unmount;
  });
  $effect(() => {
    hasChanges();
    guard.update();
  });
  return {
    get asking() {
      return asking;
    },
    leave: guard.leave,
    stay: guard.stay,
  };
}
