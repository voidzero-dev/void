import { SourceLink } from '../src/source-link.tsx';
import type { Props } from './prerendered.server.ts';

export default function Prerendered({ imageSrc, renderedAt }: Props) {
  return (
    <>
      <h1>Prerendered image</h1>
      <p>
        The loader calls <code>renderImage</code> from <code>void/image</code> and embeds the PNG in
        the page. The playground uses <code>output: &apos;static&apos;</code>, so{' '}
        <code>vp build</code> renders this page once with local Chromium and writes it to{' '}
        <code>dist/client</code>.
      </p>
      <SourceLink file="pages/prerendered.server.ts" />
      <p>
        <img src={imageSrc} width={600} height={315} alt={`Image rendered at ${renderedAt}`} />
      </p>
      <p>
        Rendered at <time dateTime={renderedAt}>{renderedAt}</time>. The time in{' '}
        <code>dist/client/prerendered.html</code> is the build time. Pages with a loader still run
        in the Worker, so <code>vp dev</code> and <code>vp preview</code> render the page again on
        each request.
      </p>
    </>
  );
}
