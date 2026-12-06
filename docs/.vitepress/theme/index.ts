import monoIcon from '@assets/icons/void-mono.svg';
import logoDark from '@assets/logos/void-dark.svg';
import logoLight from '@assets/logos/void-light.svg';
import footerBg from '@assets/void/footer-background.jpg';
import { addIcon } from '@iconify/vue';
import BaseTheme, { themeContextKey } from '@voidzero-dev/vitepress-theme';
import type { Theme } from 'vitepress';
import { h } from 'vue';
import CodeGroupSync from './CodeGroupSync.vue';
import 'virtual:group-icons.css';
import './styles.css';
import DocFooter from './DocFooter.vue';
import FileTree from './FileTree.vue';
import HeaderLogo from './HeaderLogo.vue';
import PagesFileTree from './PagesFileTree.vue';
import RoutesFileTree from './RoutesFileTree.vue';
import VoidAppFileTree from './VoidAppFileTree.vue';
import voidzeroLogoDark from './voidzero-logo-dark.svg';
import voidzeroLogoLight from './voidzero-logo-light.svg';
import workerdIcon from './workerd-icon.svg?raw';

// The theme shows the icons of Iconify by their names, and no Iconify set has the mark of
// workerd. So the sidebar gets the favicon of https://workerd.dev/ under a name of its own.
// The theme knows the name because it loads the same copy of `@iconify/vue` as this file.
addIcon('local:workerd', {
  // The `viewBox` of the file, and what its `<svg>` element holds.
  top: -6.4,
  width: 43.2,
  height: 43.2,
  body: workerdIcon.replaceAll(/^[\s\S]*?<svg[^>]*>|<\/svg>\s*$/g, ''),
});

function AsideCredit() {
  return h(
    'a',
    {
      href: 'https://voidzero.dev',
      target: '_blank',
      rel: 'noopener noreferrer',
      style: {
        marginTop: '20px',
        border: '1px solid var(--vp-c-divider)',
        borderRadius: '4px',
        padding: '12px 16px',
        fontSize: '13px',
        color: 'var(--vp-c-text-2)',
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        textDecoration: 'none',
      },
    },
    [
      h('span', { style: { fontSize: '11px' } }, 'brought to you by'),
      h('img', {
        src: voidzeroLogoDark,
        alt: 'VoidZero',
        class: 'aside-credit-logo-dark',
        style: { height: '9px' },
      }),
      h('img', {
        src: voidzeroLogoLight,
        alt: 'VoidZero',
        class: 'aside-credit-logo-light',
        style: { height: '9px', display: 'none' },
      }),
    ],
  );
}

export default {
  extends: BaseTheme,
  Layout() {
    return h(BaseTheme.Layout, null, {
      'nav-bar-title-before': () => h(HeaderLogo),
      'aside-ads-before': () => h(AsideCredit),
      'layout-bottom': () => [h(DocFooter), h(CodeGroupSync)],
    });
  },
  enhanceApp({ app }) {
    app.component('FileTree', FileTree);
    app.component('PagesFileTree', PagesFileTree);
    app.component('RoutesFileTree', RoutesFileTree);
    app.component('VoidAppFileTree', VoidAppFileTree);
    // The same assets as the theme's `src/void.ts` entry, which TypeScript cannot resolve under NodeNext.
    app.provide(themeContextKey, {
      logoDark,
      logoLight,
      logoAlt: 'Void',
      footerBg,
      monoIcon,
    });
  },
} satisfies Theme;
