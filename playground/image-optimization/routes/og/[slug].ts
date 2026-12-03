import { defineHandler } from 'void';
import { html } from 'void/html';
import { OgImageResponse } from 'void/image';
import { cards, OG_SIZE } from '../../src/cards.ts';
import type { CardSlug } from '../../src/cards.ts';

export const GET = defineHandler((c) => {
  const slug = c.req.param('slug') ?? '';
  // An unknown slug is a 404, so the optimizer has nothing to render or cache for it.
  if (!Object.hasOwn(cards, slug)) {
    return c.notFound();
  }
  const card = cards[slug as CardSlug];
  return new OgImageResponse(
    html`<article
      style="display: flex; flex-direction: column; justify-content: center; gap: 28px;
        box-sizing: border-box; width: 100%; height: 100%; padding: 80px;
        background: linear-gradient(135deg, #0f172a, #1e3a8a); color: white"
    >
      <div style="font-size: 30px; color: #7dd3fc">Image Optimization Playground</div>
      <div style="font-size: 76px; font-weight: 700; line-height: 1.1">${card.title}</div>
      <div style="font-size: 34px; opacity: 0.75">${card.author}</div>
    </article>`,
    OG_SIZE,
  );
});
