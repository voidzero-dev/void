import { reportPageError } from 'void/pages-client';
import type { ClientPageBoundary, PageError } from 'void/pages-client';
import {
  computed,
  defineAsyncComponent,
  defineComponent,
  h,
  inject,
  onErrorCaptured,
  shallowRef,
  watch,
} from 'vue';
import type { AppConfig, Component, ComponentPublicInstance, PropType } from 'vue';

/**
 * Whether a Vue failure leaves a page on screen, so it keeps Vue's usual handling instead of an
 * error page. A failed render never does: Vue swaps the component's output for an empty comment,
 * or, when an update stops partway, leaves it half patched. Vue reports those as its render
 * function and component update errors, by label in development and by error-reference code in
 * production. Any other failure, in a hook, directive, handler or watcher, or in setup of a
 * component that appears later, leaves the page and what the user typed, once the failing
 * component or the current page has mounted. Before that, nothing is on screen yet.
 */
export function isVuePageRendered(
  instance: ComponentPublicInstance | null,
  info: string,
  pageOnScreen: boolean,
): boolean {
  if (/^(?:render function|component update)$|#runtime-(?:1|15)$/.test(info)) {
    return false;
  }
  return !!instance?.$.isMounted || pageOnScreen;
}

export const PageErrorBoundary: Component = defineComponent({
  props: {
    boundary: { type: Object as PropType<ClientPageBoundary>, required: true },
    generation: { type: Number, required: true },
    onFailure: { type: Function as PropType<() => void>, required: true },
    dev: Boolean,
  },
  setup(props, { slots }) {
    const error = shallowRef<PageError | null>(null);
    // The handler the app's setup installed, if any.
    const handleAppError = inject<AppConfig['errorHandler']>('__void_app_error_handler', undefined);
    // Whether the current page has mounted. The server never mounts one.
    const pageOnScreen = inject<() => boolean>('__void_page_on_screen', () => false);
    const Fallback = computed(() =>
      defineAsyncComponent(props.boundary.load as () => Promise<{ default: Component }>),
    );
    watch(
      () => props.generation,
      () => {
        error.value = null;
      },
    );
    onErrorCaptured((failure, instance, info) => {
      if (error.value || isVuePageRendered(instance, info, pageOnScreen())) {
        return;
      }
      error.value = reportPageError(failure, props.dev);
      props.onFailure();
      // Returning false keeps outer boundaries from catching it too, and also skips the
      // app's errorHandler, so hand it the error here.
      handleAppError?.(failure, instance, info);
      return false;
    });
    return () => (error.value ? h(Fallback.value, { error: error.value }) : slots.default?.()[0]);
  },
});
