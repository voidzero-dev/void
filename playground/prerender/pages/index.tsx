import { Link } from '@void/react';
import { examples } from '../src/examples.ts';
import { SourceLink } from '../src/source-link.tsx';

export default function Home() {
  return (
    <>
      <h1>Route Prerendering Playground</h1>
      <p>
        Examples of build-time route prerendering with <code>export const prerender = true</code>{' '}
        and <code>getPrerenderPaths()</code> in <code>output: &apos;server&apos;</code>. Each has a
        live response inspector, source links, and expected results.
      </p>
      <p>
        In <code>vp dev</code>, handlers run on every request. Run <code>vp build</code> and{' '}
        <code>vp preview</code> to see prerendered routes served directly from{' '}
        <code>dist/client/__void/prerendered.json</code> with frozen <code>X-Rendered-At</code>{' '}
        timestamps.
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
