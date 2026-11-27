/** @jsxImportSource void/jsx */
import { defineHandler } from 'void';
import { ImageResponse } from 'void/image';
import { Card } from '../../src/card.tsx';

const caveat = {
  name: 'Caveat',
  data: { url: 'https://fonts.gstatic.com/s/caveat/v23/Wnz6HAc5bAfYB2Q7ZjYY.woff2' },
};

export const GET = defineHandler((c) => {
  const custom = c.req.query('font') === 'caveat';
  return new ImageResponse(
    <Card>
      <div style={{ fontSize: 88 }}>Build with Void</div>
    </Card>,
    {
      width: 1200,
      height: 630,
      font: custom ? 'Caveat' : 'Roboto',
      fonts: custom ? [caveat] : undefined,
    },
  );
});
