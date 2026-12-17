/**
 * Copies the reference on the server-rendered screen. The browser screen binds its own listener,
 * since a strict CSP may block a script it adds. Kept as source so the server page can inline it.
 * Plain HTTP away from localhost has no clipboard API, so the reference is selected instead,
 * ready to copy by hand.
 */
export const PAGE_FALLBACK_COPY_SCRIPT: string = `
for (const button of document.querySelectorAll('[data-void-copy]')) {
  button.addEventListener('click', () => {
    const label = button.querySelector('[data-void-copy-label]');
    const select = () => {
      const reference = button.closest('.vpf-reference')?.querySelector('code');
      if (reference) {
        getSelection()?.selectAllChildren(reference);
        if (label) {
          label.textContent = 'Selected';
        }
      }
    };
    if (!navigator.clipboard) {
      select();
      return;
    }
    navigator.clipboard.writeText(button.getAttribute('data-void-copy')).then(() => {
      if (label) {
        label.textContent = 'Copied';
      }
    }, select);
  });
}
`;
