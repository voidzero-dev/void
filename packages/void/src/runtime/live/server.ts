import { LiveCallerSlots } from './server-callers.ts';
import { LiveConnection } from './server-connection.ts';
import type {
  AppConnectionSlot,
  AppConnectionSlotRequest,
  AppSlotRelease,
  AppSlotRequest,
  ConnectRequest,
  ControlRequest,
  DeliveryRequest,
  LiveDurableObjectEnv,
  MissedNotice,
  PublishRequest,
  RegisterRequest,
  RevokeRequest,
  RevokedNotice,
  StaleCheckRequest,
  SubscriberRow,
} from './server-protocol.ts';
import { LiveTopic } from './server-topic.ts';

export type LiveDurableObjectInstance = {
  fetch(request: Request): Promise<Response>;
  alarm?(): Promise<void>;
};

export type LiveDurableObjectClass = {
  new (state: DurableObjectState, env: LiveDurableObjectEnv): LiveDurableObjectInstance;
};

/**
 * One Durable Object class plays every role in a live stream, chosen by its name: a browser
 * connection (`live:<stream>:connection:<id>`), a topic's root (`live:<stream>:topic:<key>`),
 * one of a large topic's parts (`...:part:<n>`), or the count of one calling app's subscriptions
 * (`live:<stream>:caller:<app>`). Each request goes to its role.
 */
export function createLiveDurableObject(): LiveDurableObjectClass {
  class VoidLiveStreamDurableObject implements LiveDurableObjectInstance {
    private connectionRole: LiveConnection | null = null;
    private topicRole: LiveTopic | null = null;
    private callerRole: LiveCallerSlots | null = null;

    constructor(
      public readonly state: DurableObjectState,
      public readonly env: LiveDurableObjectEnv,
    ) {}

    async fetch(request: Request): Promise<Response> {
      if (request.method !== 'POST') {
        return new Response('Method Not Allowed', { status: 405 });
      }
      switch (new URL(request.url).pathname) {
        case '/connect':
          return this.connection().connect(await request.json<ConnectRequest>());
        case '/control':
          return this.connection().control(await request.json<ControlRequest>());
        case '/deliver':
          return this.connection().deliver(await request.json<DeliveryRequest>());
        case '/check':
          return this.connection().check(await request.json<StaleCheckRequest>());
        case '/revoked':
          return this.connection().revoked(await request.json<RevokedNotice>());
        case '/missed':
          return this.connection().missed(await request.json<MissedNotice>());
        case '/app-slot':
          return this.caller().take(await request.json<AppSlotRequest>());
        case '/app-slot-release':
          return this.caller().release(await request.json<AppSlotRelease>());
        case '/app-connection':
          return this.caller().takeConnection(await request.json<AppConnectionSlotRequest>());
        case '/app-connection-release':
          return this.caller().releaseConnection(await request.json<AppConnectionSlot>());
        case '/register':
          return this.topic().register(await request.json<RegisterRequest>());
        case '/unregister':
          return this.topic().unregister(await request.json<Partial<SubscriberRow>>());
        case '/relay-missed':
          return this.topic().missed(await request.json<{ streamId: string; topicKey: string }>());
        case '/summary':
          return this.topic().summary(
            await request.json<{ streamId: string; topicKey: string; checkLive?: boolean }>(),
          );
        case '/publish': {
          const topic = this.topic();
          return topic.enqueue(async () => topic.publish(await request.json<PublishRequest>()));
        }
        case '/revoke': {
          const topic = this.topic();
          return topic.enqueue(async () => topic.revoke(await request.json<RevokeRequest>()));
        }
        default:
          return new Response('Not Found', { status: 404 });
      }
    }

    async alarm(): Promise<void> {
      await this.topic().alarm();
    }

    private connection(): LiveConnection {
      this.connectionRole ??= new LiveConnection(this.state, this.env);
      return this.connectionRole;
    }

    private caller(): LiveCallerSlots {
      this.callerRole ??= new LiveCallerSlots(this.state, this.env);
      return this.callerRole;
    }

    private topic(): LiveTopic {
      this.topicRole ??= new LiveTopic(this.state, this.env);
      return this.topicRole;
    }
  }

  return VoidLiveStreamDurableObject;
}
