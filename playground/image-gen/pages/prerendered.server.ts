import { defineHandler, defineHead } from 'void';
import { html } from 'void/html';
import { renderImage } from 'void/image';

export interface Props {
  imageSrc: string;
  renderedAt: string;
}

// The default for `output: 'static'`, set explicitly because this page exists to test it.
export const prerender = true;

export const loader = defineHandler(async () => {
  const renderedAt = new Date().toISOString();
  const png = await renderImage(
    html`
      <div
        style="display: flex; flex-direction: column; justify-content: center; gap: 32px;
      width: 100%; height: 100%; padding: 72px; background: #1e1b4b; color: #eef2ff"
      >
        <div style="font-size: 28px">Rendered by the prerender step</div>
        <div style="font-size: 64px; font-weight: 700">${renderedAt}</div>
      </div>
    `,
    { width: 1200, height: 630 },
  );
  let binary = '';
  for (const byte of png) {
    binary += String.fromCharCode(byte);
  }
  return {
    imageSrc: `data:image/png;base64,${btoa(binary)}`,
    renderedAt,
  } satisfies Props;
});

export const head = defineHead(() => ({ title: 'Prerendered image | ImageResponse Playground' }));
