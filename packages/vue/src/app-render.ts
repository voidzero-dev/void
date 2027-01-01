export type AppSetupModule = { id: string; file: string };

export function generateSetupCall({ file }: AppSetupModule): string {
  const option = `voidVue appSetup (${file})`;
  return `
  if (typeof setupApp !== "function") {
    throw new TypeError(${JSON.stringify(`${option} must default-export a function.`)});
  }
  const appHooks = setupApp(app);
  if (typeof appHooks?.then === "function") {
    void Promise.resolve(appHooks).catch(() => {});
    throw new TypeError(${JSON.stringify(`${option} must be synchronous.`)});
  }`;
}

export function generateSsrAppSetup(appSetup: AppSetupModule): string {
  return `
import setupApp from ${JSON.stringify(appSetup.id)};
import { isPageResponseError } from "void/pages-protocol";
async function requestApp(root, request) {
  const entry = await requestAppSetup(() => {
    const app = createSSRApp({ setup: () => entry.root.setup() });${generateSetupCall(appSetup)}
    return { app, root, appHooks };
  }, request);
  return Object.assign(entry, { root });
}`;
}

/**
 * Renders `app` to `html`, and throws the error of a page that fails to render. In production, Vue
 * only logs the errors of components and leaves what failed out of the HTML.
 *
 * Don't use Vue's `throwUnhandledErrorInProduction` for this. An error that is thrown through Vue
 * leaves the failed component current, and later requests then read its params and shared data:
 * https://github.com/vuejs/core/issues/16068
 */
export function generateSsrRender(appSetup: AppSetupModule | undefined, isDev: boolean): string {
  const handler = appSetup
    ? `const setupErrorHandler = app.config.errorHandler;
  const boundary = boundaryManifest.pages[pageObj.component];
  if (setupErrorHandler || Object.keys(boundaryManifest.plans).length) app.config.errorHandler = (error, ...args) => {
    if (!setupErrorHandler || isPageResponseError(error) || boundary?.errors.length ||
        boundaryManifest.plans[pageObj.component]) {
      renderFailure ??= { error };
    }
    try {
      setupErrorHandler?.(error, ...args);
    } catch (error) {
      renderFailure ??= { error };
    }
  };`
    : 'if (Object.keys(boundaryManifest.plans).length) app.config.errorHandler = error => { renderFailure ??= { error }; };';
  return `let renderFailure;
  const failures = [];
  ${handler}
  // \`vp dev\`, and an app that turns on \`throwUnhandledErrorInProduction\`, keep Vue's own behavior,
  // which throws the errors.
  if (!${isDev} && !app.config.errorHandler && !app.config.throwUnhandledErrorInProduction) {
    app.config.errorHandler = (error, instance, info) => {
      // Vue passes a code from https://vuejs.org/error-reference/, or a name in its development
      // build, which a Node server without NODE_ENV=production uses.
      if (!renderFailure && /(#runtime-[01]|setup function|render function)$/.test(info)) {
        failures.push({ error });
      } else if (!renderFailure && /(#runtime-13|async component loader)$/.test(info)) {
        failures.push({ error, unloaded: instance });
      } else {
        // After other errors, such as one in a watcher, Vue still renders the component. An error
        // can also arrive once the render has failed.
        console.error(error);
      }
    };
  }
  // @vitejs/plugin-vue adds each SFC that renders to \`modules\`.
  const ssrContext = {};
  const html = await renderToString(app, ssrContext).catch((error) => { renderFailure = { error }; });
  ${appSetup ? 'app.config.errorHandler = setupErrorHandler;' : ''}
  // For an async component without an \`errorComponent\`, Vue renders an empty comment.
  renderFailure ??= failures.find(({ unloaded }) => !unloaded || unloaded.$.subTree.type === Comment);
  // Void logs the error that fails the page.
  for (const { error } of failures) if (error !== renderFailure?.error) console.error(error);
  if (renderFailure) throw renderFailure.error;`;
}
