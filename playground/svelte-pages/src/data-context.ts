// The context module a data integration would ship. `vite.config.ts` registers it through a
// plugin's `api`, the way an integration's own plugin would.
declare module 'void/routes' {
  interface PagePrefetchContext {
    dataClient: string;
  }
}

export default async function dataContext() {
  return { dataClient: 'playground-data' };
}
