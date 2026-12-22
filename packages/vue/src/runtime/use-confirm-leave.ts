import { createLeaveGuard } from 'void/pages-client';
import type { LeaveConfirmation } from 'void/pages-client';
import {
  computed,
  onActivated,
  onDeactivated,
  onMounted,
  onUnmounted,
  reactive,
  shallowRef,
  toValue,
  watch,
} from 'vue';
import type { ComputedRef, Ref } from 'vue';

/**
 * Ask before the visitor leaves this page with unsaved changes. Pass a getter or ref. Show your
 * question while `asking` is true, then call `leave()` or `stay()`. It covers links,
 * `router.visit()`, Back and Forward. Closing or reloading the tab shows the browser's own
 * prompt instead.
 */
export function useConfirmLeave(
  hasChanges: (() => boolean) | Ref<boolean> | ComputedRef<boolean>,
): LeaveConfirmation {
  const guard = createLeaveGuard(() => toValue(hasChanges));
  const asking = shallowRef(false);
  guard.subscribe(() => {
    asking.value = guard.isAsking();
  });
  onMounted(guard.mount);
  // A component cached by `<KeepAlive>` leaves the page without unmounting.
  onActivated(guard.mount);
  onDeactivated(guard.unmount);
  onUnmounted(guard.unmount);
  watch(hasChanges, guard.update);
  return reactive({ asking: computed(() => asking.value), leave: guard.leave, stay: guard.stay });
}
