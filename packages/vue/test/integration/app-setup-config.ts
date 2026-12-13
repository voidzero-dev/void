/** The playground's Vue plugin call, which the app setup tests extend. */
const VUE_PLUGIN = "voidVue({ prefetch: { context: './src/prefetch-context.ts' } })";

/** Adds `appSetup` (and any plugins after it) to the copied vue-pages playground config. */
export function withAppSetup(config: string, appSetup: string, after = ''): string {
  if (!config.includes(VUE_PLUGIN)) {
    throw new Error(`Expected the playground's vite.config.ts to call ${VUE_PLUGIN}.`);
  }
  return config.replace(
    VUE_PLUGIN,
    `voidVue({ appSetup: ${JSON.stringify(appSetup)}, prefetch: { context: './src/prefetch-context.ts' } })${after}`,
  );
}
