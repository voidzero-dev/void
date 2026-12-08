/** @jsxImportSource void/jsx */
import { defineHandler } from 'void';
import { ImageResponse } from 'void/image';

export const prerender = true;

export const GET = defineHandler(
  () =>
    new ImageResponse(
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: '100%',
          height: '100%',
          background: '#0f172a',
          color: '#f8fafc',
          fontSize: 42,
          fontWeight: 700,
          borderRadius: 12,
        }}
      >
        V
      </div>,
      {
        width: 64,
        height: 64,
        headers: {
          'Cache-Control': 'public, max-age=86400',
          'X-Rendered-At': new Date().toISOString(),
        },
      },
    ),
);
