export interface Post {
  slug: string;
  title: string;
  summary: string;
  author: string;
  category: string;
  publishedAt: string;
  prebuilt: boolean;
}

export const posts: Array<Post> = [
  {
    slug: 'hello',
    title: 'Hello from Prerendered Routes',
    summary: 'Ship images, feeds, and sitemaps as static assets at build time.',
    author: 'The Void team',
    category: 'Prebuilt at build time',
    publishedAt: '2026-04-01T09:00:00Z',
    prebuilt: true,
  },
  {
    slug: 'caching',
    title: 'Cross-Build Browser Run Caching and Adaptive Concurrency',
    summary: 'Reuse rendered screenshots across builds while keeping fonts accurate.',
    author: 'The Void team',
    category: 'Prebuilt at build time',
    publishedAt: '2026-04-08T09:00:00Z',
    prebuilt: true,
  },
  {
    slug: 'on-demand',
    title: 'Unlisted Slugs Still Fall Back to Live Rendering',
    summary: 'Keep long-tail or frequently changing cards on demand without listing them.',
    author: 'The Void team',
    category: 'Rendered on demand',
    publishedAt: '2026-04-15T09:00:00Z',
    prebuilt: false,
  },
];

export function getPost(slug: string): Post | undefined {
  return posts.find((post) => post.slug === slug);
}

export function getPrebuiltPostSlugs(): Array<string> {
  return posts.flatMap((post) => (post.prebuilt ? [post.slug] : []));
}
