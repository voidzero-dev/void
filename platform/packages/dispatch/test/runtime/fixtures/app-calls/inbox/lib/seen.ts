import { getAccessIdentity, getCaller } from 'void';
import { getUser } from 'void/auth';

/** What one request to the inbox saw, so a test can tell whether the inbox ran at all. */
export type InboxVisit = {
  path: string;
  caller: { app: string } | null;
  person: { email: string; name: string | null; sub: string | null } | null;
  user: { id: string; email: string; emailVerified: boolean } | null;
};

const visits: Array<InboxVisit> = [];

/** Records and returns what `request` saw. */
export function visit(request: Request): InboxVisit {
  const user = getUser();
  const seen: InboxVisit = {
    path: new URL(request.url).pathname,
    caller: getCaller(),
    person: getAccessIdentity(request),
    user: user && { id: user.id, email: user.email, emailVerified: user.emailVerified },
  };
  visits.push(seen);
  return seen;
}

/** Every visit since the last `clearVisits()`. */
export function listVisits(): Array<InboxVisit> {
  return visits;
}

export function clearVisits(): void {
  visits.length = 0;
}
