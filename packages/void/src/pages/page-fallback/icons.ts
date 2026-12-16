// Lucide icons, inlined so the screen loads nothing. `currentColor` takes the text color.
const icon = (paths: string): string =>
  `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

export const warningIcon: string = icon(
  '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/>' +
    '<path d="M12 9v4"/>' +
    '<path d="M12 17h.01"/>',
);

export const serverIcon: string = icon(
  '<rect width="20" height="8" x="2" y="2" rx="2"/>' +
    '<rect width="20" height="8" x="2" y="14" rx="2"/>' +
    '<path d="M6 6h.01"/>' +
    '<path d="M6 18h.01"/>',
);

export const browserIcon: string = icon(
  '<rect x="2" y="4" width="20" height="16" rx="2"/>' +
    '<path d="M2 8h20"/>' +
    '<path d="M6 4v4"/>' +
    '<path d="M10 4v4"/>',
);

export const refreshIcon: string = icon(
  '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/>' + '<path d="M21 3v5h-5"/>',
);

export const homeIcon: string = icon(
  '<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/>' +
    '<path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
);

export const fingerprintIcon: string = icon(
  '<path d="M12 10a2 2 0 0 0-2 2c0 1.02-.1 2.51-.26 4"/>' +
    '<path d="M14 13.12c0 2.38 0 6.38-1 8.88"/>' +
    '<path d="M17.29 21.02c.12-.6.43-2.3.5-3.02"/>' +
    '<path d="M2 12a10 10 0 0 1 18-6"/>' +
    '<path d="M2 16h.01"/>' +
    '<path d="M21.8 16c.2-2 .131-5.354 0-6"/>' +
    '<path d="M5 19.5C5.5 18 6 15 6 12a6 6 0 0 1 .34-2"/>' +
    '<path d="M8.65 22c.21-.66.45-1.32.57-2"/>' +
    '<path d="M9 6.8a6 6 0 0 1 9 5.2v2"/>',
);

export const copyIcon: string = icon(
  '<rect width="14" height="14" x="8" y="8" rx="2"/>' +
    '<path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
);

export const clockIcon: string = icon(
  '<circle cx="12" cy="12" r="10"/>' + '<path d="M12 6v6l4 2"/>',
);
