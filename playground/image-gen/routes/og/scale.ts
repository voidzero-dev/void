import { defineHandler } from 'void';
import { html } from 'void/html';
import { ImageResponse } from 'void/image';

const allowedScales = new Set([1, 1.5, 2, 3, 4]);

export const GET = defineHandler((c) => {
  const requested = Number(c.req.query('scale') ?? '2');
  const scale = allowedScales.has(requested) ? requested : 2;
  return new ImageResponse(
    html`<div
      style="display: flex; align-items: center; justify-content: space-between;
      width: 100%; height: 100%; padding: 0 20px; border-radius: 12px;
      background: #0f172a; color: #f8fafc; border: 1px solid #334155"
    >
      <strong style="font-size: 24px">Built with Void</strong>
      <span style="font-size: 14px; color: #38bdf8">${scale}x</span>
    </div>`,
    { width: 320, height: 64, scale },
  );
});
