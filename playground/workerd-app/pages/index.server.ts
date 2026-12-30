import { defineHandler, defineHead } from 'void';

export type Props = Readonly<{
  title: string;
  answer: number;
}>;

export const loader = defineHandler<Props>(() => {
  return { title: 'Void on workerd', answer: 6 * 7 };
});

export const head = defineHead<Props>((_c, props) => {
  return { title: props.title };
});
