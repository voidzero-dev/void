import { fanOutToConnections, staleKeys } from './server-protocol.ts';
import type {
  AppSlotRelease,
  AppSlotRequest,
  LiveDurableObjectEnv,
  StaleCheckRequest,
  SubscriberRow,
} from './server-protocol.ts';

const SLOT_PREFIX = 'app-slot:';
const STALE_CHECK_TIMEOUT_MS = 1500;

/**
 * One calling app's open subscriptions to one stream (record 0105), so the stream can refuse past
 * its limit. The subscriptions live in many connection objects, one per relayed topic in the
 * calling app, so only an object of their own sees them all. Each connection takes a slot here
 * before it places a subscription, and gives it back when the subscription ends. A connection
 * that went away without giving its slots back is asked, as topics ask, once the limit is reached.
 */
export class LiveCallerSlots {
  private slots: Map<string, SubscriberRow> | null = null;

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: LiveDurableObjectEnv,
  ) {}

  async take(request: AppSlotRequest): Promise<Response> {
    const slots = await this.load();
    if (this.full(slots, request)) {
      const stale: Array<string> = [];
      await fanOutToConnections(
        this.env,
        [...slots],
        '/check',
        (subscriptions) => ({ subscriptions }) satisfies StaleCheckRequest,
        STALE_CHECK_TIMEOUT_MS,
        async (response, items) => {
          stale.push(...(await staleKeys(response, items)));
          return false;
        },
      );
      for (const key of stale) {
        slots.delete(key);
      }
      if (stale.length > 0) {
        await this.state.storage.delete(stale);
      }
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
    const slots = await this.load();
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

  private async load(): Promise<Map<string, SubscriberRow>> {
    if (!this.slots) {
      const stored = await this.state.storage.list<SubscriberRow>({ prefix: SLOT_PREFIX });
      this.slots ??= new Map(stored);
    }
    return this.slots;
  }
}

function slotKey(
  row: Pick<SubscriberRow, 'connectionId' | 'subscriptionId' | 'generation' | 'revision'>,
): string {
  return `${SLOT_PREFIX}${row.connectionId}:${row.subscriptionId}:${row.generation}:${row.revision}`;
}
