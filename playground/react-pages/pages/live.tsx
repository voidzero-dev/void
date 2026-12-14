import { useEffect, useState } from 'react';
import type { LiveClientEvent } from 'void/live';
import { connectLiveStream } from 'void/live/client';
import type { LiveSubscriptionStatus } from 'void/live/client';
import type { Props } from './live.server.ts';

type PlaygroundEvent = {
  text: string;
  sentAt: string;
};

/** The live guide's suggested copy. Connecting has no detail: the playground shows no last update. */
function statusCopy(
  status: LiveSubscriptionStatus,
  now: number,
): { label: string; detail: string } {
  switch (status.state) {
    case 'connecting':
      return { label: 'Connecting', detail: '' };
    case 'live':
      return status.missed
        ? { label: 'Live · refreshed', detail: 'Changed while you were away' }
        : { label: 'Live', detail: 'Updated just now' };
    case 'paused':
      return { label: 'Paused', detail: 'Tab hidden for 60 s' };
    case 'retrying': {
      const seconds = Math.max(0, Math.ceil((status.retryAt - now) / 1000));
      return {
        label: `Retrying in ${seconds} s`,
        detail:
          status.error.code === 'TOPIC_FULL' ? 'Lots of readers right now' : 'Updates may be late',
      };
    }
    case 'refused':
      return { label: 'Access removed', detail: 'No more updates' };
  }
}

export default function LivePage({ topic }: Props) {
  const [status, setStatus] = useState<LiveSubscriptionStatus>({ state: 'connecting' });
  const [now, setNow] = useState(() => Date.now());
  const [message, setMessage] = useState('Hello from the browser');
  const [events, setEvents] = useState<ReadonlyArray<LiveClientEvent<PlaygroundEvent>>>([]);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const endpoint = '/api/live';

  useEffect(() => {
    const stream = connectLiveStream(endpoint, { retryDelay: 500 });
    const controller = new AbortController();
    stream
      .subscribe<PlaygroundEvent>({
        id: 'react-pages-live-demo',
        topic,
        signal: controller.signal,
        onEvent(event) {
          setEvents((current) => [event, ...current].slice(0, 12));
        },
        onStatus(next) {
          setStatus(next);
          if (next.state === 'live' && next.missed) {
            // Void doesn't store events. A real app reloads its data here.
            setEvents([]);
          }
        },
      })
      .catch(() => {}); // a refusal is already in `status`
    return () => {
      controller.abort();
      stream.close();
    };
  }, [topic]);

  useEffect(() => {
    if (status.state !== 'retrying') {
      return;
    }
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [status]);

  const copy = statusCopy(status, now);

  async function publish() {
    setPending(true);
    setError(null);
    try {
      const response = await fetch('/api/live/publish', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message }),
      });
      if (!response.ok) {
        throw new Error(await response.text());
      }
      setMessage('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(false);
    }
  }

  return (
    <div>
      <h1>Live Streams</h1>
      <p>
        Topic: <code>{topic}</code>
      </p>
      <p>
        Status: <strong data-state={status.state}>{copy.label}</strong>
        {copy.detail && <small> · {copy.detail}</small>}
      </p>
      {error && <p style={{ color: 'crimson' }}>{error}</p>}

      <form
        onSubmit={(event) => {
          event.preventDefault();
          void publish();
        }}
      >
        <label>
          Message: <input value={message} onChange={(event) => setMessage(event.target.value)} />
        </label>{' '}
        <button type="submit" disabled={pending}>
          {pending ? 'Publishing...' : 'Publish'}
        </button>
      </form>

      <h2>Events</h2>
      {events.length === 0 ? (
        <p>No events yet. Publish a message to see it fan out over SSE.</p>
      ) : (
        <ol>
          {events.map((event, index) => (
            <li key={event.eventId ?? index}>
              <strong>{event.data.text}</strong>{' '}
              <small>
                {event.type ?? 'message'} · {event.eventId ?? 'no event id'} · {event.data.sentAt}
              </small>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
