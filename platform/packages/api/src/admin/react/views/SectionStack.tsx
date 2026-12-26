/** @jsxImportSource react */

import type { HTMLAttributes, FormHTMLAttributes } from 'react';

export type SectionStackProps = HTMLAttributes<HTMLElement> &
  Pick<FormHTMLAttributes<HTMLFormElement>, 'method' | 'action'> & {
    as?: 'section' | 'div' | 'header' | 'form';
    gap?: number;
    maxWidth?: number;
  };

export function SectionStack({
  as: Element = 'section',
  gap = 4,
  maxWidth,
  className = '',
  ...props
}: SectionStackProps) {
  return (
    <Element
      {...props}
      className={`void-admin-stack ${className}`}
      style={{ gap: gap * 4, maxWidth }}
    />
  );
}
