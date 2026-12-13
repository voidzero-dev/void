import { defineHandler, defineHead } from 'void';

export type Props = Readonly<{ people: Array<string> }>;

// The hub reads its own props as it renders, so it breaks if it ever renders with
// the props of the page it is leaving for.
export const loader = defineHandler<Props>(() => ({ people: ['ada', 'grace'] }));

// The hub's own head, which a page rendered from clientProps must not keep.
export const head = defineHead(() => ({
  title: 'Client Props',
  meta: [{ name: 'description', content: 'Pages that render without their loader' }],
}));
