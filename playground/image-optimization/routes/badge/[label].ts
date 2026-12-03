import { defineHandler } from 'void';
import { html } from 'void/html';
import { ImageResponse } from 'void/image';
import { BADGE_SIZE, badgeLabels } from '../../src/cards.ts';

const labels: ReadonlyArray<string> = badgeLabels;

export const GET = defineHandler((c) => {
  const label = c.req.param('label') ?? '';
  // The label is part of the path and checked against a fixed list. A free
  // query string would let anyone request an unlimited number of images.
  if (!labels.includes(label)) {
    return c.notFound();
  }
  // Drawn at twice the displayed size, so the 2x candidate is sharp.
  return new ImageResponse(
    html`<div
      style="display: flex; align-items: center; justify-content: center; box-sizing: border-box;
        width: 100%; height: 100%; border-radius: 24px; background: #0f172a; color: white;
        font-size: 56px; font-weight: 700"
    >
      ${label}
    </div>`,
    {
      width: BADGE_SIZE.width * 2,
      height: BADGE_SIZE.height * 2,
      headers: { 'cache-control': 'public, max-age=3600' },
    },
  );
});
