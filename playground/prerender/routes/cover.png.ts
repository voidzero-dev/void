import { html } from 'void/html';
import { ImageResponse } from 'void/image';

export const prerender = true;

export function GET() {
  return new ImageResponse(
    html`<div
      style="display: grid; align-content: end; gap: 16px; width: 100%; height: 100%;
        padding: 48px; box-sizing: border-box; color: white; font-family: sans-serif;
        background: linear-gradient(125deg, #172554, #047857)"
    >
      <span style="font-size: 24px">VOID FIELD NOTES</span>
      <strong style="font-size: 64px">The build edition</strong>
    </div>`,
    { width: 800, height: 400 },
  );
}
