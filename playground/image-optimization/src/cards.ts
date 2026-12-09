import { lake, portrait } from './photos.ts';

export const cards = {
  lake: { title: 'A cabin by the lake', author: 'Luca Bravo', cover: lake },
  mountains: { title: 'Morning in the mountains', author: 'Luca Bravo', cover: portrait },
} satisfies Record<string, { title: string; author: string; cover: string }>;

export type CardSlug = keyof typeof cards;

export const isCard = (slug: string): slug is CardSlug => Object.hasOwn(cards, slug);

/**
 * A card as `Image` takes it: the URL its route answers and the size the
 * route renders. The route and the pages both read it, so the size is
 * written once.
 */
export function cardImage(slug: CardSlug) {
  return { src: `/og/${slug}`, width: 1200, height: 630 };
}

export const badgeLabels = ['Preview', 'Beta', 'Stable'] as const;

export type BadgeLabel = (typeof badgeLabels)[number];

export const isBadgeLabel = (label: string): label is BadgeLabel =>
  (badgeLabels as ReadonlyArray<string>).includes(label);

/** Rendered at twice the 320 × 64 it is shown at, so the 2x candidate is sharp. */
export function badgeImage(label: BadgeLabel) {
  return { src: `/badge/${label}`, width: 640, height: 128 };
}
