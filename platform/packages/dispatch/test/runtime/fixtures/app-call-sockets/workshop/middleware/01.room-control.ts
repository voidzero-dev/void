// @ts-expect-error -- The build provides this module.
import { ComputersComputerWs } from 'virtual:void-routes';
import { defineMiddleware } from 'void';
import { hold } from '../src/hold';

/** What the test does to a room from outside it, on `/__room?computer=&action=`. */
type RoomInstance = {
  fetch: (this: RoomInstance, request: Request) => Promise<Response>;
  alarm(): Promise<void>;
  state: {
    abort(reason: string): void;
    getWebSockets(): Array<RoomSocket>;
    storage: {
      getAlarm(): Promise<number | null>;
      get<T>(key: string): Promise<T | undefined>;
      put(key: string, value: object): Promise<void>;
      delete(key: string): Promise<boolean>;
    };
  };
};
type RoomSocket = {
  readyState: number;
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
const now = Date.now.bind(Date);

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
      const { storage } = this.state;
      const rooms = await storage.get<object>('rooms');
      if (url.searchParams.has('forget')) {
        await storage.delete('rooms');
      }
      const taken = url.searchParams.get('taken');
      if (taken) {
        // Places that another room's connections would take.
        const until = Date.now() + 3_600_000;
        await storage.put('rooms', { ...rooms, elsewhere: { count: Number(taken), at: 0, until } });
      }
      return Response.json(Object.values(rooms ?? {}));
    }
    if (url.searchParams.has('restart')) {
      this.state.abort('restarted');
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
  const clock = c.req.query('clock');
  if (clock) {
    // This many ms ahead, for the Worker and its rooms.
    Date.now = () => now() + Number(clock);
    return c.body(null, 204);
  }
  const held = c.req.query('hold');
  if (held) {
    hold.on = held === 'on';
    return c.body(null, 204);
  }
  const namespace = (c.env as unknown as Record<string, RoomNamespace>).ComputersComputerWs;
  // `?counter=` names the object that counts an app's connections, instead of a room.
  const counter = c.req.query('counter');
  const id = namespace.idFromName(
    counter ? `__void:app-sockets:${counter}` : `computer=${c.req.query('computer')}`,
  );
  const answer = namespace.get(id).fetch(`https://room.test/${new URL(c.req.url).search}`);
  // A room that restarts can't answer.
  return c.req.query('restart') === undefined ? answer : answer.catch(() => c.body(null, 204));
});
