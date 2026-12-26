/** @jsxImportSource react */

import type { ReactNode } from 'react';

/** The server sorts and paginates these tables. Keep wide rows inside their own scroll area. */
export function AdminTable({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className="void-table-scroll">
      <table className={className}>{children}</table>
    </div>
  );
}
