/** @jsxImportSource void/jsx */
import { defineHandler } from 'void';
import { ImageResponse } from 'void/image';
import type { BrowserRunDefaultFontFamily } from 'void/image';
import { Card } from '../../src/card.tsx';

const font: Array<BrowserRunDefaultFontFamily> = [
  'Bitstream Vera Sans',
  'Noto Sans CJK JP',
  'KacstBook',
  'Garuda',
];

export const GET = defineHandler(
  () =>
    new ImageResponse(
      <Card>
        <div style={{ fontSize: 54, fontWeight: 700 }}>Hello, Łódź! → ★</div>
        <div style={{ fontSize: 36 }}>Тёплый чай · Свіжі булочки / Ελληνικά</div>
        <div style={{ fontSize: 60 }}>骨 直 令 / 世界 / タワー</div>
        <div style={{ fontSize: 44 }}>مرحبا بالعالم</div>
        <div style={{ fontSize: 44 }}>สวัสดีชาวโลก</div>
      </Card>,
      { width: 1200, height: 630, font },
    ),
);
