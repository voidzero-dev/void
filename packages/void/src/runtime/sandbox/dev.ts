/**
 * Set on the dev Worker when the dev server starts without the Sandbox image because Docker
 * doesn't answer. Its value is the message of the error that `getSandbox()` throws.
 */
export const SANDBOX_DEV_UNAVAILABLE_BINDING = '__VOID_SANDBOX_DEV_UNAVAILABLE';

export const SANDBOX_DOCKER_UNAVAILABLE_MESSAGE =
  "Docker isn't running, so sandboxes are unavailable in the dev server. Start Docker and restart the dev server.";
