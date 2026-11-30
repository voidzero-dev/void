import { Link } from '@void/react';
import { examples } from '../src/examples.ts';
import { SourceLink } from '../src/source-link.tsx';

export default function Home() {
  return (
    <>
      <h1>ImageResponse Playground</h1>
      <p>
        Examples of <code>ImageResponse</code> from <code>void/image</code>. Each has a live
        preview, source links, and expected results.
      </p>
      <p>
        <Link href="/prerendered">Prerendered image</Link>: a page that renders an image during{' '}
        <code>vp build</code>.
      </p>
      <div className="examples">
        {examples.map((example) => {
          const href = `/examples/${example.id}`;
          return (
            <section className="example" key={example.id}>
              <h2>
                <Link href={href}>{example.title}</Link>
              </h2>
              <p>{example.description}</p>
              <SourceLink file={example.file} />
              <pre>{example.code}</pre>
              <p>
                <Link href={href}>Open demo</Link>
              </p>
            </section>
          );
        })}
      </div>
    </>
  );
}
