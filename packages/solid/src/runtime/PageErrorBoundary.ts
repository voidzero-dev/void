import { createComponent, createEffect, ErrorBoundary, lazy, Suspense } from 'solid-js';
import type { Component, JSX } from 'solid-js';
import { reportPageError, showTerminalPageError } from 'void/pages-client';
import type { ClientPageBoundary, ErrorPageProps } from 'void/pages-client';

type Props = {
  boundaries?: Array<ClientPageBoundary> | undefined;
  terminal?: boolean | undefined;
  url?: string | undefined;
  server?: boolean | undefined;
  generation: number;
  onFailure: () => void;
  dev?: boolean | undefined;
  children?: JSX.Element;
};
function noop(): void {}

export function PageErrorBoundary(props: Props): JSX.Element {
  let previous = props.generation;
  let resetBoundary = noop;
  createEffect(() => {
    if (previous !== props.generation) {
      previous = props.generation;
      resetBoundary();
    }
  });
  return createComponent(ErrorBoundary, {
    fallback(error, reset) {
      if (props.server) {
        throw error;
      }
      if (props.terminal) {
        props.onFailure();
        showTerminalPageError(props.url, { error, dev: props.dev });
        return null;
      }
      const [boundary, ...outer] = props.boundaries ?? [];
      if (!boundary) {
        throw error;
      }
      const Fallback = lazy(boundary.load as () => Promise<{ default: Component<ErrorPageProps> }>);
      const pageError = reportPageError(error, props.dev);
      resetBoundary = reset;
      props.onFailure();
      return createComponent(PageErrorBoundary, {
        boundaries: outer,
        get generation() {
          return props.generation;
        },
        onFailure: props.onFailure,
        dev: props.dev,
        get children() {
          return createComponent(Suspense, {
            fallback: null,
            get children() {
              return createComponent(Fallback, { error: pageError });
            },
          });
        },
      });
    },
    get children() {
      return props.children;
    },
  });
}
