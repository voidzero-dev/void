/** @jsxImportSource void/jsx */
import { defineHandler } from 'void';
import { ImageResponse } from 'void/image';
import { Card } from '../../src/card.tsx';

export const GET = defineHandler(
  () =>
    new ImageResponse(
      <Card>
        <div style={{ fontSize: 68, fontWeight: 700 }}>Ship something great 🚀</div>
        <div style={{ fontSize: 108 }}>😀 👩‍💻 🎉 🌍 ❤️</div>
      </Card>,
      { width: 1200, height: 630 },
    ),
);
