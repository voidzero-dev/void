/** @jsxImportSource react */

import { CopyButton as Copy } from '@nkzw/design';
export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  return (
    <Copy text={text} size="small" variant="quiet" copiedLabel="Copied!">
      {label}
    </Copy>
  );
}
