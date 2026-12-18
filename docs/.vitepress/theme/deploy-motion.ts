// Finish the orange sweep even on a short hover. Arm the return only once
// the button is orange so it doesn't animate on the initial page load.
function trackSweep(event: AnimationEvent) {
  const link = event.currentTarget;
  if (!(link instanceof HTMLElement)) {
    return;
  }
  if (event.animationName === 'cloudflare-enter') {
    link.classList.toggle('is-sweeping', event.type === 'animationstart');
    link.classList.toggle('is-orange', event.type === 'animationend');
  } else if (event.animationName === 'cloudflare-exit' && event.type !== 'animationstart') {
    link.classList.remove('is-orange');
  }
}

export const deployMotion = {
  animationstart: trackSweep,
  animationend: trackSweep,
  animationcancel: trackSweep,
};
