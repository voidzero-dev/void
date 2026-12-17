import { LiveConnection } from './server-connection.ts';
import type {
  ConnectRequest,
  ControlRequest,
  DeliveryRequest,
  LiveDurableObjectEnv,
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
 * connection (`live:<stream>:connection:<id>`), a topic's root (`live:<stream>:topic:<key>`), or
 * one of a large topic's parts (`...:part:<n>`). Each request goes to its role.
 */
export function createLiveDurableObject(): LiveDurableObjectClass {
  class VoidLiveStreamDurableObject implements LiveDurableObjectInstance {
    private connectionRole: LiveConnection | null = null;
    private topicRole: LiveTopic | null = null;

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
        case '/register':
          return this.topic().register(await request.json<RegisterRequest>());
        case '/unregister':
          return this.topic().unregister(await request.json<Partial<SubscriberRow>>());
        case '/summary':
          return this.topic().summary(await request.json<{ streamId: string; topicKey: string }>());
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

    private topic(): LiveTopic {
      this.topicRole ??= new LiveTopic(this.state, this.env);
      return this.topicRole;
    }
  }

  return VoidLiveStreamDurableObject;
}
