import { defineHandler } from 'void';
import { html } from 'void/html';
import { getImageUrl, OgImageResponse } from 'void/image';
import { cardImage, cards, isCard } from '../../src/cards.ts';

export const GET = defineHandler((c) => {
  const slug = c.req.param('slug') ?? '';
  // An unknown slug is a 404, so the optimizer has nothing to render or cache for it.
  if (!isCard(slug)) {
    return c.notFound();
  }
  const card = cards[slug];
  const { width, height } = cardImage(slug);
  // The browser that draws the card downloads the cover at the card's width,
  // not the original file. It needs an absolute URL.
  const cover = getImageUrl({ src: card.cover, width, base: c.req.url });
  return new OgImageResponse(
    html`<article
      style="position: relative; display: flex; flex-direction: column; justify-content: center;
        gap: 28px; box-sizing: border-box; width: 100%; height: 100%; padding: 80px;
        background: #0f172a; color: white"
    >
      <img
        src="${cover}"
        alt=""
        style="position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover"
      />
      <div
        style="position: absolute; inset: 0;
          background: linear-gradient(90deg, rgb(15 23 42 / 0.95), rgb(15 23 42 / 0.3))"
      ></div>
      <div style="position: relative; font-size: 30px; color: #7dd3fc">
        Image Optimization Playground
      </div>
      <div style="position: relative; font-size: 76px; font-weight: 700; line-height: 1.1">
        ${card.title}
      </div>
      <div style="position: relative; font-size: 34px; opacity: 0.75">${card.author}</div>
    </article>`,
    { width, height },
  );
});
