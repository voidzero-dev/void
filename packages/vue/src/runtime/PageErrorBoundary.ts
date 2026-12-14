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
import type { AppConfig, Component, PropType } from 'vue';

/**
 * Whether a Vue failure came after the component rendered: in an event handler, a watcher, or a
 * hook that runs once it is mounted. Its content is on screen, so it stays, and the failure
 * keeps Vue's usual handling. Failures in setup, render or the hooks before mounting leave
 * nothing to show, so they get an error page. Vue passes a label in development and an
 * error-reference link with the code in production.
 */
export function isVueErrorAfterRender(info: string): boolean {
  return /^(?:(?:native|component) event handler|watcher (?:getter|callback|cleanup function)|(?:mounted|beforeUnmount|unmounted|activated|deactivated) hook|updated)$|#runtime-(?:[2-6]|m|u|bum|um|a|da)$/.test(
    info,
  );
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
      if (error.value || isVueErrorAfterRender(info)) {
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
