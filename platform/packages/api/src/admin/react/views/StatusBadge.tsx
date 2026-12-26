/** @jsxImportSource react */

import { Badge } from '@nkzw/design';

export function StatusBadge({
  label,
  variant,
}: {
  label: string;
  variant: 'neutral' | 'error' | 'success' | 'warning' | 'info';
}) {
  return (
    <Badge
      tone={variant === 'error' ? 'danger' : variant === 'success' ? 'success' : 'neutral'}
      className={
        variant === 'warning' ? 'void-warning' : variant === 'info' ? 'void-info' : undefined
      }
    >
      {label}
    </Badge>
  );
}
