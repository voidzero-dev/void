import { defineHandler } from 'void';

export type Props = Readonly<{
  kind: 'document' | 'navigation' | 'prefetch';
}>;

export const loader = defineHandler<Props>((c) => {
  if (c.isPrefetch()) {
    return { kind: 'prefetch' };
  }
  return { kind: c.isClientNavigation() ? 'navigation' : 'document' };
});
