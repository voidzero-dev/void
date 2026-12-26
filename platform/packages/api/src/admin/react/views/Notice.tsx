/** @jsxImportSource react */

import { Note } from '@nkzw/design';
import type { ReactNode } from 'react';
export function Notice({
  status,
  title,
  description,
  endContent,
  role,
}: {
  status: 'error' | 'info' | 'warning' | 'success';
  title: ReactNode;
  description?: ReactNode;
  endContent?: ReactNode;
  role?: 'alert';
}) {
  return (
    <Note
      role={role}
      tone={status === 'error' ? 'danger' : status === 'info' ? 'note' : status}
      title={title}
    >
      {description}
      {endContent}
    </Note>
  );
}
