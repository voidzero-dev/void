import { pageNonce } from 'void/pages-client';

/**
 * The request's Content Security Policy nonce, for an inline `<script>` or `<style>` the
 * component renders, or `undefined` when the page has none. Server and browser return
 * the same value, so the tag hydrates without a mismatch.
 */
export function useNonce(): string | undefined {
  return pageNonce();
}
