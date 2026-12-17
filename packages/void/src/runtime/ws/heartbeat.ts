/**
 * The heartbeat `connect()` sends and the room's runtime answers through
 * `setWebSocketAutoResponse`, without waking the room. Neither is JSON, so neither can collide
 * with an app's messages.
 */
export const HEARTBEAT_PING = 'void:ping';
export const HEARTBEAT_PONG = 'void:pong';
