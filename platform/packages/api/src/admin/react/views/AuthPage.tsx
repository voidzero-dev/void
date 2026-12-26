/** @jsxImportSource react */

import { Box } from '@nkzw/design';
import type { ReactNode } from 'react';
import { VoidLogo } from './VoidLogo.tsx';

export function AuthPage({
  platformName,
  children,
}: {
  platformName: string;
  children: ReactNode;
}) {
  return (
    <main className="void-auth-page">
      <div className="void-auth-container">
        <div className="void-auth-brand">
          <VoidLogo />
          <span>{platformName}</span>
        </div>
        <Box className="void-auth-card" aria-labelledby="void-auth-title">
          {children}
        </Box>
      </div>
    </main>
  );
}
