// @ts-expect-error -- The build provides this module.
import { ComputersComputerWs } from 'virtual:void-routes';
import { defineMiddleware } from 'void';

/** What the test does to a room from outside it, on `/__room?computer=&action=`. */
type RoomInstance = {
  fetch: (this: RoomInstance, request: Request) => Promise<Response>;
  alarm(): Promise<void>;
  state: {
    getWebSockets(): Array<RoomSocket>;
    storage: { getAlarm(): Promise<number | null>; list(): Promise<Map<string, object>> };
  };
};
type RoomSocket = {
  readyState: number;
  close(code: number, reason: string): void;
  serializeAttachment(value: Attachment): void;
  deserializeAttachment(): Attachment;
};
type RoomNamespace = {
  idFromName(name: string): { toString(): string };
  get(id: { toString(): string }): { fetch(url: string): Promise<Response> };
};
type RoomClass = { prototype: RoomInstance };
type Attachment = { app?: { project?: string; closeAt?: number } };

let ready = false;

/** Lets a request read a room's connections, change what is stored with them, or run its alarm. */
function reachIntoRooms(): void {
  const { prototype } = ComputersComputerWs as unknown as RoomClass;
  const { fetch } = prototype;
  prototype.fetch = async function (request) {
    const url = new URL(request.url);
    if (url.hostname !== 'room.test') {
      return fetch.call(this, request);
    }
    if (url.searchParams.has('counter')) {
      return Response.json(Object.fromEntries(await this.state.storage.list()));
    }
    const sockets = this.state.getWebSockets();
    const change = url.searchParams.get('change');
    if (change) {
      for (const socket of sockets) {
        const stored = socket.deserializeAttachment();
        const app = { ...stored.app, ...(JSON.parse(change) as object) };
        socket.serializeAttachment({ ...stored, app });
      }
    }
    if (url.searchParams.has('end')) {
      // Closes the ones whose time is up, as a wake or the alarm would, in the middle of an event.
      for (const socket of sockets.slice(0, 1)) {
        socket.close(1012, 'reconnect');
      }
    }
    if (url.searchParams.has('alarm')) {
      await this.alarm();
    }
    return Response.json({
      open: sockets.filter((socket) => socket.readyState === 1).length,
      alarm: await this.state.storage.getAlarm(),
      closeAt: sockets.map((socket) => socket.deserializeAttachment().app?.closeAt),
    });
  };
}

export default defineMiddleware(async (c, next) => {
  if (!ready) {
    ready = true;
    reachIntoRooms();
  }
  if (c.req.path !== '/room-control') {
    return next();
  }
  const namespace = (c.env as unknown as Record<string, RoomNamespace>).ComputersComputerWs;
  // `?counter=` names the object that counts an app's connections, instead of a room.
  const counter = c.req.query('counter');
  const id = namespace.idFromName(
    counter ? `__void:app-sockets:${counter}` : `computer=${c.req.query('computer')}`,
  );
  return namespace.get(id).fetch(`https://room.test/${new URL(c.req.url).search}`);
});
