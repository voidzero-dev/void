/** Sizes shared by the image routes and the `Image` elements that show them. */
export const OG_SIZE = { width: 1200, height: 630 };
export const BADGE_SIZE = { width: 320, height: 64 };

export const cards = {
  lake: { title: 'A cabin by the lake', author: 'Luca Bravo' },
  mountains: { title: 'Morning in the mountains', author: 'Luca Bravo' },
} satisfies Record<string, { title: string; author: string }>;

export type CardSlug = keyof typeof cards;

export const badgeLabels = ['Preview', 'Beta', 'Stable'] as const;

export type BadgeLabel = (typeof badgeLabels)[number];
