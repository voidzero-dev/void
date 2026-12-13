import { nonceAttr } from '../../../pages/head.ts';
import notFoundPage from './404.html?raw';
import serverErrorPage from './500.html?raw';
import { inlineErrorPageAssets } from './inline.ts';
import script from './script.js?raw';
import stylesheet from './style.css?raw';

const pages = { 404: notFoundPage, 500: serverErrorPage };

export function renderDefaultErrorPage(status: 404 | 500, nonce?: string): string {
  return inlineErrorPageAssets(pages[status], stylesheet, script, nonceAttr(nonce));
}
