import { AppCallError, sendAppCall } from '../app-call/send.ts';
import { connectLiveStream } from './client.ts';
import type { LiveClient, LiveSubscriptionStatus } from './client.ts';
import { fetchEventSource } from './fetch-event-source.ts';
import type { LiveClientEvent } from './index.ts';
import type { LiveRelayTarget } from './server-protocol.ts';

export type LiveRelayHandlers = {
  /** An event the other app published on the relayed topic. */
  onEvent(event: LiveClientEvent): void;
  /** The relay can't tell whether it missed events, so its subscribers can't either. */
  onMissed(): void;
};

/**
 * One relayed topic's subscription to another app's stream (record 0105), held by the topic's
 * root object while any of its own subscribers remain. It goes through `callApp()` as the app
 * alone, so it never carries a person, and reconnects and resumes with the `void/live` client:
 * the other app closes it every 15 minutes, and checks every reconnect against `callers` and
 * `allowApps` again.
 */
export class LiveRelay {
  private readonly client: LiveClient;
  /** The relay replaces one that lost its place, so the first `live` reports missed. */
  private missedOnLive: boolean;
  /** The other app refused the subscription, so the client gave it up. */
  refused = false;

  constructor(
    target: LiveRelayTarget,
    private readonly handlers: LiveRelayHandlers,
    { recovering }: { recovering: boolean },
  ) {
    this.missedOnLive = recovering;
    const app = target.app;
    const call = (url: string, init: RequestInit) => {
      const { pathname, search } = new URL(url);
      // The stream's own signal ends it, so `callApp()`'s 5-second default never applies to it.
      // Control requests get that default when the client sends no signal.
      const { credentials: _credentials, ...rest } = init;
      return sendAppCall(app, `${pathname}${search}`, rest, 'app');
    };
    this.client = connectLiveStream(new URL(target.path, 'https://app-call.invalid'), {
      eventSource: fetchEventSource(call),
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

  private status(target: LiveRelayTarget, status: LiveSubscriptionStatus): void {
    if (status.state === 'live' && (status.missed || this.missedOnLive)) {
      this.missedOnLive = false;
      this.handlers.onMissed();
    } else if (status.state === 'refused') {
      this.refused = true;
      console.warn(
        `live: app "${target.app}" refused the relay's subscription to "${target.topic}": ${status.error.message}`,
      );
    }
  }
}
