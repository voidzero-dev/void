import { defineHandler } from 'void';
import { html } from 'void/html';

export const GET = defineHandler((c) =>
  c.html(
    html`<!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <link
            rel="alternate"
            type="application/rss+xml"
            href="/rss.xml"
            title="Void Field Notes"
          />
          <title>Void Field Notes</title>
        </head>
        <body>
          <main>
            <h1>Void Field Notes</h1>
            <a href="/cover.png">
              <img
                src="/cover.png"
                width="800"
                height="400"
                style="max-width: 100%; height: auto"
                alt="Void Field Notes: The build edition"
              />
            </a>
            <p>The build renders this PNG and publishes an <a href="/rss.xml">RSS feed</a>.</p>
          </main>
        </body>
      </html>`,
  ),
);
