import { AppCallError, sendAppCall } from '../app-call/send.ts';
import { connectLiveStream } from './client.ts';
import type { LiveClient, LiveSubscriptionStatus } from './client.ts';
import { fetchEventSource } from './fetch-event-source.ts';
import type { LiveClientEvent, LiveControlResponse } from './index.ts';
import type { LiveRelayTarget } from './server-protocol.ts';

export type LiveRelayHandlers = {
  /** An event the other app published on the relayed topic. */
  onEvent(event: LiveClientEvent): void;
  /** The relay can't tell whether it missed events, so its subscribers can't either. */
  onMissed(): void;
  /** The other app refused the relay, so it stopped. */
  onRefused(): void;
};

/**
 * One relayed topic's subscription to another app's stream (record 0105), held by the topic's
 * root object while any of its own subscribers remain. It goes through `callApp()` as the app
 * alone, so it never carries a person, and reconnects and resumes with the `void/live` client:
 * the other app closes it every 15 minutes, and checks every reconnect against `callers` and
 * `allowApps` again.
 *
 * A refusal stops it: the gate refusing the call, a 401 or 403 from the other app on the stream
 * or a subscribe, or its limits for this app. Each retry would be a request that app pays for, and
 * a refusal rarely lifts within seconds, so the topic tries again on a subscribe once the refusal
 * is 30 seconds old, and on its own once it's 15 minutes old. The relay backs off only while the
 * other app is unavailable, its `onSubscribe` fails or the stream dropped.
 */
export class LiveRelay {
  private readonly client: LiveClient;
  /**
   * Whether it has been live. Its topic's subscribers were live before it, so its first `live`
   * reports missed: it can't tell what the other app published until then.
   */
  private wasLive = false;
  /** The other app refused the relay, so it stopped. */
  refused = false;

  constructor(
    target: LiveRelayTarget,
    private readonly handlers: LiveRelayHandlers,
  ) {
    const app = target.app;
    const call = async (url: string, init: RequestInit) => {
      const { pathname, search } = new URL(url);
      // The stream's own signal ends it, so `callApp()`'s 5-second default never applies to it.
      // Control requests get that default when the client sends no signal.
      const { credentials: _credentials, ...rest } = init;
      try {
        const response = await sendAppCall(app, `${pathname}${search}`, rest, 'app');
        // The other app's middleware, `onConnect` or control checks refuse the stream or a
        // subscribe with a 401 or 403.
        if (response.status === 401 || response.status === 403) {
          const body = (await response.clone().text()).trim().slice(0, 200);
          this.refuse(target, `it answered ${response.status}${body && ` ("${body}")`}.`);
        }
        return response;
      } catch (error) {
        if (error instanceof AppCallError && error.code === 'refused') {
          this.refuse(target, error.message);
        }
        throw error;
      }
    };
    const openStream = async (url: string, init: RequestInit) => {
      const response = await call(url, init);
      // Its stream refuses past the connections it allows this app.
      if (response.status === 409) {
        const body = await response
          .clone()
          .json<LiveControlResponse>()
          .catch(() => null);
        if (body?.accepted === false && body.error.code === 'SUBSCRIPTION_LIMIT') {
          this.refuse(target, body.error.message);
        }
      }
      return response;
    };
    this.client = connectLiveStream(new URL(target.path, 'https://app-call.invalid'), {
      eventSource: fetchEventSource(openStream),
      fetch: (input, init) => call(String(input), init ?? {}),
      releaseHiddenAfter: false,
      onError: (error) => {
        const cause = (error as { error?: unknown }).error ?? error;
        console.warn(
          `live: relaying "${target.topic}" from app "${target.app}" failed: ${
            cause instanceof AppCallError || cause instanceof Error ? cause.message : String(cause)
          }`,
        );
      },
    });
    void this.client
      .subscribe({
        id: 'relay',
        topic: target.topic,
        onEvent: (event) => this.handlers.onEvent(event),
        onStatus: (status) => this.status(target, status),
      })
      .catch(() => {});
  }

  close(): void {
    this.client.close();
  }

  private refuse(target: LiveRelayTarget, reason: string): void {
    if (this.refused) {
      return;
    }
    this.refused = true;
    this.client.close();
    this.handlers.onRefused();
    console.warn(
      `live: app "${target.app}" refused the relay's subscription to "${target.topic}": ${reason} The relay stops, and tries again on a subscribe after 30 seconds or on its own after 15 minutes. Check that app's \`callers\`, and its stream route's \`allowApps\`, middleware and \`onSubscribe\`.`,
    );
  }

  private status(target: LiveRelayTarget, status: LiveSubscriptionStatus): void {
    if (status.state === 'live' && (status.missed || !this.wasLive)) {
      this.wasLive = true;
      this.handlers.onMissed();
    } else if (status.state === 'refused') {
      this.refuse(target, status.error.message);
    } else if (status.state === 'retrying' && status.error.code === 'INTERNAL_ERROR') {
      console.warn(
        `live: relaying "${target.topic}" from app "${target.app}" failed and will be retried: ${status.error.message}`,
      );
    }
  }
}
