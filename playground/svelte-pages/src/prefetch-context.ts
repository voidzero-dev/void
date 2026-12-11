// The `context` each page's `prefetch` receives. An app would export its data client here.
declare module 'void/routes' {
  interface PagePrefetchContext {
    appName: string;
  }
}

export default { appName: 'Svelte Pages Demo' };
