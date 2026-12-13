import { defineHandler, defineHead } from 'void';

export type Props = Readonly<{
  content: string;
}>;

export const loader = defineHandler<Props>(() => {
  return { content: 'About page content' };
});

// A prerender keeps relative social preview URLs as written.
export const head = defineHead(() => ({
  meta: [{ property: 'og:image', content: '/og.jpg' }],
}));
