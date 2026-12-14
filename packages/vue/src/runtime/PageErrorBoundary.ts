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
      if (error.value) {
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
