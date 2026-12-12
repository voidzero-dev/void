import { defineHandler } from 'void';

export type Props = Readonly<{
  kind: 'document' | 'navigation' | 'prefetch';
}>;

// `?prefetch` asks whether this is a prefetch, so its prefetch is not reused.
export const loader = defineHandler<Props>((c) => {
  if (c.req.query('prefetch') !== undefined && c.isPrefetch()) {
    return { kind: 'prefetch' };
  }
  return { kind: c.isClientNavigation() ? 'navigation' : 'document' };
});
