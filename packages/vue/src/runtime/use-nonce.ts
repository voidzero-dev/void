import { documentNonce } from 'void/pages-client';
import { inject } from 'vue';

/**
 * The request's Content Security Policy nonce, for an inline `<script>` or `<style>` the
 * component renders, or `undefined` when the page has none. Call it in `setup`. Server and
 * browser return the same value, so the tag hydrates without a mismatch.
 */
export function useNonce(): string | undefined {
  return typeof document === 'undefined'
    ? inject<string | undefined>('__void_nonce', undefined)
    : documentNonce();
}
