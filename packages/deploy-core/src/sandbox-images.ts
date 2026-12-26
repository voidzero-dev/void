/** Cloudflare's managed Node.js image. It has no registry reference, so a container's own image map can't hold it. */
export const SANDBOX_NODE_IMAGE = 'cloudflare/debian-trixie';
/** The name of the image in `sandbox.image`, next to the names in `sandbox.images`. */
export const DEFAULT_SANDBOX_IMAGE_NAME = 'default';
/** The images one app can have, with the default. */
const MAX_SANDBOX_IMAGES = 10;
/** Keeps the whole list within the 5 KB that Cloudflare allows for a text binding. */
const MAX_SANDBOX_IMAGE_LENGTH = 400;

/** Named images under the Durable Object scheduling policy must be digest-pinned. */
export function isSandboxRegistryImage(image: string): boolean {
  return /^registry\.cloudflare\.com\/[^/@\s]+\/[^@\s]+@sha256:[a-f\d]{64}$/.test(image);
}

/** Whether a platform can run this image: Cloudflare's own, or one pinned in its registry. */
export function isSandboxPlatformImage(image: unknown): image is string {
  return (
    typeof image === 'string' &&
    image.length <= MAX_SANDBOX_IMAGE_LENGTH &&
    (image === SANDBOX_NODE_IMAGE || isSandboxRegistryImage(image))
  );
}

/** What's wrong with the names in `sandbox.images`, to follow the option in an error, or `null`. */
export function sandboxImageNamesError(names: ReadonlyArray<string>): string | null {
  if (names.includes(DEFAULT_SANDBOX_IMAGE_NAME)) {
    return "can't list an image named default. The default image is sandbox.image.";
  }
  const invalid = names.find((name) => !/^[a-z][a-z0-9-]{0,31}$/.test(name));
  if (invalid !== undefined) {
    return `has the name ${JSON.stringify(invalid)}. A name starts with a lowercase letter and has up to 32 lowercase letters, digits and hyphens.`;
  }
  return names.length < MAX_SANDBOX_IMAGES
    ? null
    : `lists ${names.length + 1} images with the default. An app can have up to ${MAX_SANDBOX_IMAGES}.`;
}

/** `default` first, then the others by name, so every deployment lists them alike. */
export function sortedSandboxImageNames(images: Readonly<Record<string, string>>): Array<string> {
  const { [DEFAULT_SANDBOX_IMAGE_NAME]: _, ...named } = images;
  return [DEFAULT_SANDBOX_IMAGE_NAME, ...Object.keys(named).sort()];
}
