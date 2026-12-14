import { nonceAttr } from '../../../pages/head.ts';
import notFoundPage from './404.html?raw';
import { inlineErrorPageAssets } from './inline.ts';
import script from './script.js?raw';
import stylesheet from './style.css?raw';

/** Void's built-in 404 page. Server errors use the Pages fallback screen instead. */
export function renderDefaultNotFoundPage(nonce?: string): string {
  return inlineErrorPageAssets(notFoundPage, stylesheet, script, nonceAttr(nonce));
}
