import { defineHandler, defineHead, defer } from 'void';
import type { Deferred } from 'void';
import type { PageParams } from 'void/routes';

export type Props = Readonly<{
  name: string;
  source: 'loader' | 'client';
  visits: Deferred<number>;
}>;

export const loader = defineHandler<Props>((c) => {
  const { name } = c.req.param() as PageParams<'/client-props/[name]'>;
  return { name, source: 'loader', visits: defer(async () => 1) };
});

export const head = defineHead<Props>((_c, props) => ({ title: `Loader ${props.name}` }));
