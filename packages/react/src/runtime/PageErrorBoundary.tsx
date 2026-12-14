import React, { Component, Suspense, lazy } from 'react';
import type { ReactNode } from 'react';
import { reportPageError } from 'void/pages-client';
import type { ClientPageBoundary, ErrorPageProps, PageError } from 'void/pages-client';

type ReactPageBoundary = ClientPageBoundary<React.ComponentType<ErrorPageProps>>;

type Props = {
  boundary: ReactPageBoundary;
  generation: number;
  dev?: boolean;
  children?: ReactNode;
  onFailure(): void;
};

type BoundaryState = {
  generation: number;
  failed: boolean;
  /** Set once the failure is reported, in the commit that caught it. */
  pageError: PageError | null;
};

const fallbacks = new Map<string, React.LazyExoticComponent<React.ComponentType<ErrorPageProps>>>();
function fallbackFor(boundary: ReactPageBoundary) {
  let fallback = fallbacks.get(boundary.id);
  if (!fallback) {
    fallback = lazy(boundary.load);
    fallbacks.set(boundary.id, fallback);
  }
  return fallback;
}

/** Native boundaries recover only descendants, so fallback failures reach the parent. */
export class PageErrorBoundary extends Component<Props, BoundaryState> {
  state: BoundaryState = {
    generation: this.props.generation,
    failed: false,
    pageError: null,
  };
  static getDerivedStateFromProps(
    props: Props,
    state: { generation: number },
  ): BoundaryState | null {
    return props.generation !== state.generation
      ? { generation: props.generation, failed: false, pageError: null }
      : null;
  }
  static getDerivedStateFromError(): Partial<BoundaryState> {
    return { failed: true };
  }
  componentDidCatch(error: unknown): void {
    // The root's onCaughtError skips this boundary, so this is the one report.
    this.setState({ pageError: reportPageError(error, this.props.dev) });
    this.props.onFailure();
  }
  render(): ReactNode {
    if (this.state.failed) {
      const Fallback = fallbackFor(this.props.boundary);
      const { pageError } = this.state;
      return pageError ? (
        <Suspense fallback={null}>
          <Fallback error={pageError} />
        </Suspense>
      ) : null;
    }
    return this.props.children;
  }
}
