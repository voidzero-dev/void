// Copies the reference on the server-rendered screen. The browser screen binds its own
// listener, since a strict CSP may block a script it adds.
for (const button of document.querySelectorAll('[data-void-copy]')) {
  button.addEventListener('click', () => {
    const label = button.querySelector('[data-void-copy-label]');
    navigator.clipboard.writeText(button.getAttribute('data-void-copy')).then(
      () => {
        if (label) {
          label.textContent = 'Copied';
        }
      },
      () => {},
    );
  });
}
