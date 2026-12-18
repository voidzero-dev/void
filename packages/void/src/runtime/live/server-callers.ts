import { fanOutToConnections, staleKeys } from './server-protocol.ts';
import type {
  AppConnectionSlot,
  AppConnectionSlotRequest,
  AppSlotRelease,
  AppSlotRequest,
  LiveDurableObjectEnv,
  StaleCheckRequest,
  SubscriberRow,
} from './server-protocol.ts';

const SLOT_PREFIX = 'app-slot:';
const CONNECTION_SLOT_PREFIX = 'app-connection:';
const STALE_CHECK_TIMEOUT_MS = 1500;

/**
 * One calling app's open subscriptions and connections to one stream (record 0105), so the stream
 * can refuse past its limits. The subscriptions live in many connection objects, one per relayed
 * topic in the calling app, so only an object of their own sees them all. Each connection takes a
 * slot here when it opens and before it places a subscription, and gives it back when that ends. A
 * connection that went away without giving its slots back is asked, as topics ask, once a limit is
 * reached.
 */
export class LiveCallerSlots {
  private slots: Map<string, SubscriberRow> | null = null;
  private connections: Map<string, AppConnectionSlot> | null = null;

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: LiveDurableObjectEnv,
  ) {}

  async take(request: AppSlotRequest): Promise<Response> {
    const slots = await this.loadSlots();
    if (this.full(slots, request)) {
      await this.dropStale(slots, (rows) => ({ subscriptions: rows }));
    }
    // Checked again after the awaits above, with none before the slot is taken.
    if (this.full(slots, request)) {
      return Response.json(
        {
          message: `live: app "${request.caller}" already holds ${request.maxSubscriptions} open subscriptions to this stream, the most one calling app may hold.`,
        },
        { status: 409 },
      );
    }
    const key = slotKey(request.row);
    slots.set(key, request.row);
    await this.state.storage.put(key, request.row);
    return Response.json({ ok: true });
  }

  async release(request: AppSlotRelease): Promise<Response> {
    const slots = await this.loadSlots();
    const keys = request.subscriptions.map((subscription) =>
      slotKey({ ...subscription, connectionId: request.connectionId }),
    );
    for (const key of keys) {
      slots.delete(key);
    }
    await this.state.storage.delete(keys);
    return Response.json({ ok: true });
  }

  /**
   * A slot for one open connection. A connection reconnecting takes over its own slot, so only a
   * new connection counts against the limit.
   */
  async takeConnection(request: AppConnectionSlotRequest): Promise<Response> {
    const connections = await this.loadConnections();
    const key = connectionSlotKey(request.slot.connectionId);
    const full = () => !connections.has(key) && connections.size >= request.maxConnections;
    if (full()) {
      // Any open stream answers; a connection object that lost its stream answers 410.
      await this.dropStale(connections, () => ({ subscriptions: [] }));
    }
    if (full()) {
      return Response.json(
        {
          message: `live: app "${request.caller}" already holds ${request.maxConnections} open connections to this stream, the most one calling app may hold.`,
        },
        { status: 409 },
      );
    }
    connections.set(key, request.slot);
    await this.state.storage.put(key, request.slot);
    return Response.json({ ok: true });
  }

  /** Gives back a connection's slot, unless a newer stream of the same connection holds it. */
  async releaseConnection(slot: AppConnectionSlot): Promise<Response> {
    const connections = await this.loadConnections();
    const key = connectionSlotKey(slot.connectionId);
    if (connections.get(key)?.generation === slot.generation) {
      connections.delete(key);
      await this.state.storage.delete(key);
    }
    return Response.json({ ok: true });
  }

  /** Asks the connections holding `held` which of them are gone, and forgets those. */
  private async dropStale<Row extends AppConnectionSlot | SubscriberRow>(
    held: Map<string, Row>,
    body: (rows: Array<Row>) => StaleCheckRequest,
  ): Promise<void> {
    const stale: Array<string> = [];
    await fanOutToConnections(
      this.env,
      [...held],
      '/check',
      body,
      STALE_CHECK_TIMEOUT_MS,
      async (response, items) => {
        stale.push(...(await staleKeys(response, items)));
        return false;
      },
    );
    for (const key of stale) {
      held.delete(key);
    }
    if (stale.length > 0) {
      await this.state.storage.delete(stale);
    }
  }

  /**
   * Whether the app holds its limit without this subscription. A subscription replacing one with
   * the same id on the same connection holds the slot of the one it replaces.
   */
  private full(slots: Map<string, SubscriberRow>, request: AppSlotRequest): boolean {
    const held = new Set<string>();
    for (const row of slots.values()) {
      held.add(`${row.connectionId}\u0000${row.subscriptionId}`);
    }
    return (
      !held.has(`${request.row.connectionId}\u0000${request.row.subscriptionId}`) &&
      held.size >= request.maxSubscriptions
    );
  }

  private async loadSlots(): Promise<Map<string, SubscriberRow>> {
    if (!this.slots) {
      const stored = await this.state.storage.list<SubscriberRow>({ prefix: SLOT_PREFIX });
      this.slots ??= new Map(stored);
    }
    return this.slots;
  }

  private async loadConnections(): Promise<Map<string, AppConnectionSlot>> {
    if (!this.connections) {
      const stored = await this.state.storage.list<AppConnectionSlot>({
        prefix: CONNECTION_SLOT_PREFIX,
      });
      this.connections ??= new Map(stored);
    }
    return this.connections;
  }
}

function slotKey(
  row: Pick<SubscriberRow, 'connectionId' | 'subscriptionId' | 'generation' | 'revision'>,
): string {
  return `${SLOT_PREFIX}${row.connectionId}:${row.subscriptionId}:${row.generation}:${row.revision}`;
}

function connectionSlotKey(connectionId: string): string {
  return `${CONNECTION_SLOT_PREFIX}${connectionId}`;
}
