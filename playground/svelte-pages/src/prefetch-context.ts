// Builds the `context` each page's `prefetch` receives. An app would return its data client here.
declare module 'void/routes' {
  interface PagePrefetchContext {
    appName: string;
  }
}

export default function prefetchContext() {
  return { appName: 'Svelte Pages Demo' };
}
