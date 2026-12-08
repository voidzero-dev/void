import { defineHandler, defineHead } from 'void';
import { getExample, routePath } from '../../src/examples.ts';

export interface Props {
  variant: string;
  values: Record<string, string>;
  targetUrl: string;
}

export const loader = defineHandler((c) => {
  const example = getExample(c.req.param('variant') ?? '');
  if (!example) {
    return c.notFound();
  }
  const values = Object.fromEntries(
    example.controls.map((control) => {
      const requested = c.req.query(control.name) ?? control.value;
      const value =
        control.options && !control.options.some((option) => option.value === requested)
          ? control.value
          : requested.slice(0, 200);
      return [control.name, value];
    }),
  );
  return {
    variant: example.id,
    values,
    targetUrl: routePath(example.id, values),
  } satisfies Props;
});

export const head = defineHead<Props>((c, props) => {
  const example = getExample(props.variant);
  if (!example) {
    throw new Error(`Unknown example: ${props.variant}`);
  }
  const meta: Array<{ property?: string; name?: string; content: string }> = [
    { property: 'og:title', content: example.title },
  ];
  if (example.kind === 'image') {
    meta.push(
      { property: 'og:image', content: new URL(props.targetUrl, c.req.url).href },
      { name: 'twitter:card', content: 'summary_large_image' },
    );
  }
  return {
    title: `${example.title} | Route Prerendering Playground`,
    meta,
  };
});
