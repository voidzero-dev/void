/** Rooms wait in `onConnect`, and some in another hook, while this is on, so the test can open more connections meanwhile. */
export const hold = { on: false };

export async function released(): Promise<void> {
  while (hold.on) {
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
}
