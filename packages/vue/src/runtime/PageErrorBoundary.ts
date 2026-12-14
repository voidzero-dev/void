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
 * Whether a Vue failure leaves a page on screen: the failing component has mounted, or the
 * current page has. The page stays and the failure keeps Vue's usual handling, so a throw in any
 * hook, directive, handler or watcher, or in a component that appears later, doesn't lose what
 * the user typed. Anything else failed before the page could show, such as a new page during
 * navigation, a layout created with it, or a broken error component, so it gets an error page.
 */
export function isVuePageRendered(
  instance: ComponentPublicInstance | null,
  pageOnScreen: boolean,
): boolean {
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
      if (error.value || isVuePageRendered(instance, pageOnScreen())) {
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
