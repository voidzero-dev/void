import { defineHandler, defineHead } from 'void';

export type Props = Readonly<{
  description: string;
}>;

export const loader = defineHandler<Props>(() => {
  return { description: 'A statically prerendered page from Node.js.' };
});

// A prerender keeps relative social preview URLs as written.
export const head = defineHead(() => ({
  meta: [{ property: 'og:image', content: '/og.jpg' }],
}));
