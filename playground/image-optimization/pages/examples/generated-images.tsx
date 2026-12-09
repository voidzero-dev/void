import { getImageProps, Image } from '@void/react';
import { useState } from 'react';
import { badgeImage, badgeLabels, cardImage, cards } from '../../src/cards.ts';
import type { BadgeLabel } from '../../src/cards.ts';
import { Demo, Preview } from '../../src/demo.tsx';

// The object carries the card's size, so no width or height is repeated here.
const card = { src: cardImage('lake'), alt: `${cards.lake.title} by ${cards.lake.author}` };

export default function GeneratedImages() {
  const [label, setLabel] = useState<BadgeLabel>(badgeLabels[0]);
  const [result, setResult] = useState('');
  const [pending, setPending] = useState(false);

  async function compareResponses() {
    setPending(true);
    const { props } = getImageProps(card);
    setResult('Requesting the card…');
    try {
      const responses = await Promise.all(
        [props.src, card.src.src].map(async (url) => {
          const response = await fetch(url);
          const bytes = (await response.arrayBuffer()).byteLength;
          const cache = response.headers.get('x-void-image-cache');
          return `HTTP ${response.status} · ${response.headers.get('content-type')} · ${bytes.toLocaleString()} bytes${cache ? ` · cache ${cache}` : ''}`;
        }),
      );
      setResult(`Optimized: ${responses[0]}\nRoute: ${responses[1]}`);
    } catch (error) {
      setResult(String(error));
    } finally {
      setPending(false);
    }
  }

  return (
    <Demo id="generated-images">
      <div className="controls">
        <label>
          Badge label
          <select value={label} onChange={(event) => setLabel(event.target.value as BadgeLabel)}>
            {badgeLabels.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
        </label>
        <button type="button" disabled={pending} onClick={compareResponses}>
          Compare responses
        </button>
      </div>
      {result && <pre role="status">{result}</pre>}
      <Preview label="Card from /og/lake — optimized">
        <Image {...card} sizes="(max-width: 800px) 90vw, 60vw" />
      </Preview>
      <Preview label="Card from /og/lake — the route’s PNG (unoptimized)">
        <Image {...card} unoptimized />
      </Preview>
      <Preview key={label} label={`Badge from /badge/${label}`}>
        <Image src={badgeImage(label)} alt={`${label} badge`} width={320} />
      </Preview>
    </Demo>
  );
}
