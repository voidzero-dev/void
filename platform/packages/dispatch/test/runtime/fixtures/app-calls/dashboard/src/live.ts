import { getAccessIdentity } from 'void';
import { defineLiveStream } from 'void/live';

// Each tab is the person Access verified on its request. The relay to the inbox still goes as
// the dashboard alone.
const identifyConnection = ({ request }: { request: Request }) =>
  getAccessIdentity(request)?.email ?? null;

/** Relays the inbox's `presence` and `Person:<id>` topics to the dashboard's tabs as `inbox:<topic>`. */
export const live = defineLiveStream({
  id: 'app',
  identifyConnection,
  relay: { inbox: { path: '/live', topics: ['presence', 'Person:*'] } },
});

/** The same relay from the inbox's stream route that doesn't list the dashboard in `allowApps`. */
export const privateRelay = defineLiveStream({
  id: 'private-relay',
  identifyConnection,
  relay: { inbox: { path: '/private-live', topics: ['presence', 'Person:*'] } },
});
