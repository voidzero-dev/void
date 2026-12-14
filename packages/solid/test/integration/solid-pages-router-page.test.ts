import {
  defineRouterPageContract,
  PROBE_LINKS,
} from '../../../../test/pages-router-page-contract.ts';

const links = Object.entries(PROBE_LINKS)
  .map(([id, href]) => `<Link href="${href}" data-testid="${id}">${id}</Link>`)
  .join('\n      ');

defineRouterPageContract({
  playground: 'playground/solid-pages',
  extension: 'tsx',
  probe: `import { onMount } from 'solid-js';
import { Link, useNavigation, useRouter } from '@void/solid';

export default function RouterProbe() {
  const router = useRouter();
  const navigation = useNavigation();
  onMount(() => {
    (window as Window & { __routerProbeReady?: boolean }).__routerProbeReady = true;
  });
  return (
    <div>
      <pre id="router-page">
        {JSON.stringify({ page: router.page, navigation: navigation.page ?? null, state: navigation.state })}
      </pre>
      ${links}
      <button data-testid="visit-settings" onClick={() => void router.visit('/@jdoe/settings')}>
        settings
      </button>
    </div>
  );
}
`,
  page: (probe) => `import RouterProbe from '${probe}';

export default function Page() {
  return <RouterProbe />;
}
`,
});
