import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { createLeaveGuard } from 'void/pages-client';
import type { LeaveConfirmation } from 'void/pages-client';

const notAsking = () => false;

/**
 * Ask before the visitor leaves this page with unsaved changes. Show your question while
 * `asking` is true, then call `leave()` or `stay()`. It covers links, `router.visit()`, Back
 * and Forward. Closing or reloading the tab shows the browser's own prompt instead.
 */
export function useConfirmLeave(hasChanges: boolean): LeaveConfirmation {
  const [{ guard, setChanges }] = useState(() => {
    let latest = hasChanges;
    const guard = createLeaveGuard(() => latest);
    return {
      guard,
      setChanges: (next: boolean) => {
        latest = next;
        guard.update();
      },
    };
  });
  // Suspense runs layout cleanups when it hides a page, whose text is still there to lose.
  useEffect(() => {
    guard.mount();
    return guard.unmount;
  }, [guard]);
  useLayoutEffect(() => setChanges(hasChanges), [setChanges, hasChanges]);
  const asking = useSyncExternalStore(guard.subscribe, guard.isAsking, notAsking);
  return { asking, leave: guard.leave, stay: guard.stay };
}
