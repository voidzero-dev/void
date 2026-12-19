import { createEffect, createSignal, on, onCleanup, onMount, untrack } from 'solid-js';
import type { Accessor } from 'solid-js';
import { createLeaveGuard } from 'void/pages-client';
import type { LeaveConfirmation } from 'void/pages-client';

/**
 * Ask before the visitor leaves this page with unsaved changes. Pass an accessor. Show your
 * question while `asking` is true, then call `leave()` or `stay()`. It covers links,
 * `router.visit()`, Back and Forward. Closing or reloading the tab shows the browser's own
 * prompt instead.
 */
export function useConfirmLeave(hasChanges: Accessor<boolean>): LeaveConfirmation {
  const guard = createLeaveGuard(() => untrack(hasChanges));
  const [asking, setAsking] = createSignal(false);
  guard.subscribe(() => {
    setAsking(guard.isAsking());
  });
  onMount(guard.mount);
  onCleanup(guard.unmount);
  createEffect(on(hasChanges, guard.update));
  return {
    get asking() {
      return asking();
    },
    leave: guard.leave,
    stay: guard.stay,
  };
}
