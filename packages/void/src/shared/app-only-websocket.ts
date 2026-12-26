/**
 * The error for a WebSocket route with `allowApps` and `onRequest`. The build gives it when it can
 * see the hook, and the room when it starts otherwise.
 */
export function appOnlyOnRequestError(route: string): Error {
  return new Error(
    `websocket: '${route}' has allowApps and onRequest. With allowApps, only the listed apps can use the file, and only to open a WebSocket, so onRequest never runs. Move it to an HTTP route.`,
  );
}
