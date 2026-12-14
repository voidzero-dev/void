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
 * Whether a Vue failure came from a page that is already on screen: the failing component has
 * mounted, or it sits inside the page and the page has mounted. The page stays and the failure
 * keeps Vue's usual handling. Anything else failed before it could show, such as a page, layout
 * or error component that has not mounted yet, so it gets an error page. Keying on mount state
 * rather than on Vue's error `info` covers every hook, directive, handler and watcher without
 * listing them.
 */
export function isVuePageRendered(
  instance: ComponentPublicInstance | null,
  page: Component | null,
): boolean {
  const failed = instance?.$;
  if (!failed) {
    return false;
  }
  if (failed.isMounted) {
    return true;
  }
  // Each navigation renders the page as a new instance, so it mounts afresh.
  for (let current = failed.parent; current; current = current.parent) {
    if (current.type === page) {
      return current.isMounted;
    }
  }
  return false;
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
    const currentPage = inject<() => Component | null>('__void_page_component', () => null);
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
      if (error.value || isVuePageRendered(instance, currentPage())) {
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
