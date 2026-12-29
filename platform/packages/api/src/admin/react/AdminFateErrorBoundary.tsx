/** @jsxImportSource react */

import { Component } from 'react';
import type { ReactNode } from 'react';
import { FateRequestError } from 'react-fate';
import { AdminErrorPage } from './views/AdminErrorPage.tsx';

type FateErrorState = { error: unknown };

export class AdminFateErrorBoundary extends Component<
  { children: ReactNode; platformName: string },
  FateErrorState
> {
  state: FateErrorState = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  render() {
    const { error } = this.state;
    if (error) {
      const { status, message } =
        error instanceof FateRequestError
          ? error
          : { status: 500, message: 'The admin page could not be loaded.' };
      return (
        <AdminErrorPage message={message} status={status} platformName={this.props.platformName} />
      );
    }
    return this.props.children;
  }
}
