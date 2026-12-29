/** @jsxImportSource react */

/** A message that a terminal shows too, with the parts between backticks as code. */
export function InlineCode({ children }: { children: string }) {
  return children
    .split('`')
    .map((part, index) => (index % 2 === 1 ? <code key={index}>{part}</code> : part));
}
