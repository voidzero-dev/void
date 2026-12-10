// Windows file durations measured in https://github.com/voidzero-dev/void/actions/runs/36572350995.
// Edited suites use conservative estimates adjusted for removed browser cases and duplicate builds.
// The split browser suites (page-errors-*, server-auth-errors-*, http-errors-playground-*) use twice
// their local macOS durations until a Windows run supplies measured values.
// These values schedule shards only; every discovered test is still included.
export const integrationTimings: Readonly<Record<string, number>> = {
  'packages/md/test/integration/markdown-blog.test.ts': 42_014,
  'packages/react/test/integration/react-pages-client.test.ts': 43_000,
  'packages/react/test/integration/react-pages-navigation-fallback.test.ts': 6920,
  'packages/solid/test/integration/solid-pages-playground.test.ts': 39_000,
  'packages/svelte/test/integration/svelte-pages-client.test.ts': 30_000,
  'packages/void/test/e2e/cloudflare-deploy-live.test.ts': 6,
  'packages/void/test/integration/analog.test.ts': 38_000,
  'packages/void/test/integration/astro.test.ts': 36_000,
  'packages/void/test/integration/cli-help.test.ts': 1718,
  'packages/void/test/integration/cli-runtime-check.test.ts': 900,
  'packages/void/test/integration/cloudflare-deploy-build.test.ts': 6700,
  'packages/void/test/integration/cloudflare-durable-build.test.ts': 15_000,
  'packages/void/test/integration/cloudflare-isr-policy.test.ts': 15_391,
  'packages/void/test/integration/durable-state-rpc.test.ts': 1160,
  'packages/void/test/integration/env-cli.test.ts': 2970,
  'packages/void/test/integration/env-server-build.test.ts': 873,
  'packages/void/test/integration/env-types-typecheck.test.ts': 1395,
  'packages/void/test/integration/full-deploy-manifest.test.ts': 6370,
  'packages/void/test/integration/http-errors-playground-dev.test.ts': 40_000,
  'packages/void/test/integration/http-errors-playground-production.test.ts': 37_000,
  'packages/void/test/integration/image-preview.test.ts': 12_000,
  'packages/void/test/integration/kitchen-sink-build.test.ts': 7365,
  'packages/void/test/integration/kitchen-sink.test.ts': 20_887,
  'packages/void/test/integration/mysql-test.test.ts': 11_000,
  'packages/void/test/integration/named-layouts.test.ts': 9939,
  'packages/void/test/integration/nitro-worker.test.ts': 30_000,
  'packages/void/test/integration/node-static-md.test.ts': 2000,
  'packages/void/test/integration/node-static.test.ts': 13_667,
  'packages/void/test/integration/node-target.test.ts': 10_833,
  'packages/void/test/integration/nuxt.test.ts': 43_000,
  'packages/void/test/integration/operator-cli.test.ts': 4910,
  'packages/void/test/integration/page-errors-react.test.ts': 27_000,
  'packages/void/test/integration/page-errors-solid.test.ts': 16_000,
  'packages/void/test/integration/page-errors-svelte.test.ts': 17_000,
  'packages/void/test/integration/page-errors-vue.test.ts': 15_000,
  'packages/void/test/integration/pages-target-assets.test.ts': 10_966,
  'packages/void/test/integration/pg-api-test.test.ts': 11_000,
  'packages/void/test/integration/pg-test.test.ts': 16_237,
  'packages/void/test/integration/plugin-env-schema.test.ts': 236,
  'packages/void/test/integration/prepare-cli.test.ts': 1957,
  'packages/void/test/integration/queue-dispatch.test.ts': 208,
  'packages/void/test/integration/react-router.test.ts': 21_000,
  'packages/void/test/integration/sandbox-managed-rpc.test.ts': 722,
  'packages/void/test/integration/server-auth-errors-session.test.ts': 31_000,
  'packages/void/test/integration/server-auth-errors-signed-in.test.ts': 32_000,
  'packages/void/test/integration/server-auth-errors-signed-out.test.ts': 31_000,
  'packages/void/test/integration/spa-middleware-auth.test.ts': 26_264,
  'packages/void/test/integration/ssr-playground.test.ts': 13_008,
  'packages/void/test/integration/static-pages.test.ts': 7034,
  'packages/void/test/integration/sveltekit.test.ts': 32_000,
  'packages/void/test/integration/tanstack-solid-start.test.ts': 20_000,
  'packages/void/test/integration/tanstack-start.test.ts': 12_000,
  'packages/void/test/integration/trigger-auth.test.ts': 400,
  'packages/void/test/integration/vinext-app.test.ts': 12_000,
  'packages/void/test/integration/vinext-pages.test.ts': 9000,
  'packages/void/test/integration/websocket-middleware.test.ts': 11_188,
  'packages/void/test/integration/websockets-playground.test.ts': 16_783,
  // Twice its local macOS duration: two dev servers.
  'packages/void/test/integration/workerd-target-dev.test.ts': 8000,
  // Twice its local macOS duration: three builds, three previews and a dev server, and six
  // workerd runs outside Windows, one of which waits two seconds for an alarm.
  'packages/void/test/integration/workerd-target-env.test.ts': 21_000,
  // One build and five workerd runs outside Windows, two of which wait for the next full
  // minute, when workerd runs a cron job: between 10 and 70 seconds on macOS.
  'packages/void/test/integration/workerd-target-events.test.ts': 70_000,
  // Twice its local macOS duration: one build, a dev server and a preview, a queue that
  // delivers a message again after a second, and one whose three batches take a second in dev.
  'packages/void/test/integration/workerd-target-parity.test.ts': 14_000,
  // Twice its local macOS duration: one build, a preview and one over HTTPS, and five more
  // previews and a workerd run outside Windows.
  'packages/void/test/integration/workerd-target-preview.test.ts': 13_000,
  // Twice its local macOS duration: one build, a preview, and a workerd run outside Windows.
  'packages/void/test/integration/workerd-target-realtime.test.ts': 6000,
  // Twice its local macOS duration: one build and a preview, which serves a page until it is
  // stale after a second.
  'packages/void/test/integration/workerd-target-revalidation.test.ts': 6000,
  // Twice its local macOS duration: six builds, four more that stop before they build anything,
  // and three workerd runs outside Windows.
  'packages/void/test/integration/workerd-target.test.ts': 14_000,
  'packages/vue/test/integration/vue-pages-client.test.ts': 34_000,
};
