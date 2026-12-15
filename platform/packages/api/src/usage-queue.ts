import { recordPeople } from './analytics/people/record.ts';
import type { PeopleVisit } from './analytics/people/record.ts';
import { createDb, getProjectUsageOwnershipSnapshot, getUser } from './db.ts';
import type { ApiEnv } from './env.ts';
import { isPeopleActor } from './people-actor.ts';
import { getCurrentBillingPeriodStart } from './tiers.ts';
import type { UsageEventSource } from './usage-auth.ts';
import {
  ensureUsageSigningKey,
  SANDBOX_USAGE_RETENTION_MS,
  verifyUsageEnvelope,
} from './usage-auth.ts';
import type { UsageEvent } from './usage-auth.ts';
import { hasNoMeteredFields, METERED_USAGE, meteredUsageKindForSource } from './usage-metered.ts';

const PLATFORM_STATIC_ASSET_FAILURES: ReadonlySet<NonNullable<UsageEvent['failureKind']>> = new Set(
  ['platform-static-asset-timeout', 'platform-static-asset-error', 'platform-static-asset-missing'],
);

function nonnegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function hasNoSandboxFields(event: Record<string, unknown>): boolean {
  return (
    event.sandboxRuntimeSeconds === undefined &&
    event.sandboxInstanceId === undefined &&
    event.sandboxMeteredFrom === undefined &&
    event.sandboxMeteredThrough === undefined
  );
}

function validSignedEvent(source: UsageEventSource, value: unknown): UsageEvent | null {
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  const event = value as Record<string, unknown>;
  if (
    typeof event.projectId !== 'string' ||
    event.projectId.length === 0 ||
    event.projectId.length > 256
  ) {
    return null;
  }
  const meteredKind = meteredUsageKindForSource(source);
  if (source === 'dispatch') {
    if (event.requests !== 1 || !nonnegativeSafeInteger(event.responseBytes)) {
      return null;
    }
    if (
      (event.status !== undefined && !nonnegativeSafeInteger(event.status)) ||
      (event.failureKind !== undefined &&
        !PLATFORM_STATIC_ASSET_FAILURES.has(
          event.failureKind as NonNullable<UsageEvent['failureKind']>,
        )) ||
      !hasNoSandboxFields(event) ||
      !hasNoMeteredFields(event)
    ) {
      return null;
    }
  } else if (meteredKind !== undefined) {
    const metered = METERED_USAGE[meteredKind];
    if (
      event.requests !== 0 ||
      event.responseBytes !== 0 ||
      event.status !== undefined ||
      event.failureKind !== undefined ||
      metered.callId(event) === null ||
      metered.amount(event) === null ||
      !hasNoSandboxFields(event) ||
      !hasNoMeteredFields(event, meteredKind)
    ) {
      return null;
    }
  } else if (
    !hasNoMeteredFields(event) ||
    event.requests !== 0 ||
    event.responseBytes !== 0 ||
    typeof event.sandboxInstanceId !== 'string' ||
    event.sandboxInstanceId.length === 0 ||
    event.sandboxInstanceId.length > 1024 ||
    !nonnegativeSafeInteger(event.sandboxMeteredFrom) ||
    !nonnegativeSafeInteger(event.sandboxMeteredThrough) ||
    event.sandboxMeteredThrough < Date.now() - SANDBOX_USAGE_RETENTION_MS ||
    event.sandboxMeteredThrough <= event.sandboxMeteredFrom ||
    (event.sandboxMeteredThrough - event.sandboxMeteredFrom) % 1000 !== 0 ||
    event.sandboxRuntimeSeconds !== undefined
  ) {
    return null;
  }
  return event as UsageEvent;
}

/** Bytes an area may have; dispatch cuts it to this. */
const MAX_PEOPLE_AREA_BYTES = 128;

/** The People part of a dispatch message: the actor, its generation and maybe an area. */
type PeoplePart = Readonly<{ actor: string; generation: number; area?: string }>;

/** Non-empty, at most 128 UTF-8 bytes, no NUL and no lone surrogate, so Postgres takes it. */
function isPeopleArea(value: string): boolean {
  if (value.length === 0 || value.length > MAX_PEOPLE_AREA_BYTES) {
    return false;
  }
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code === 0) {
      return false;
    }
    if (code >= 0xd8_00 && code <= 0xdb_ff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc_00 && next <= 0xdf_ff)) {
        return false;
      }
      bytes += 4;
      index++;
    } else if (code >= 0xdc_00 && code <= 0xdf_ff) {
      return false;
    } else {
      bytes += code < 0x80 ? 1 : code < 0x8_00 ? 2 : 3;
    }
  }
  return bytes <= MAX_PEOPLE_AREA_BYTES;
}

/**
 * The People part of a signed dispatch message, parsed apart from billing.
 * `null` when there is none or any of it is bad: a bad part drops only itself,
 * never the billing event (`validSignedEvent` does not look at these keys).
 */
function parsePeopleFields(source: UsageEventSource, event: unknown): PeoplePart | null {
  if (source !== 'dispatch' || typeof event !== 'object' || event === null) {
    return null;
  }
  const { actor, peopleGeneration, area } = event as Record<string, unknown>;
  if (
    !isPeopleActor(actor) ||
    typeof peopleGeneration !== 'number' ||
    !Number.isSafeInteger(peopleGeneration) ||
    peopleGeneration < 1
  ) {
    return null;
  }
  if (area === undefined) {
    return { actor, generation: peopleGeneration };
  }
  return typeof area === 'string' && isPeopleArea(area)
    ? { actor, generation: peopleGeneration, area }
    : null;
}

/** The event without its People keys, so the usage counter never receives an actor. */
function withoutPeopleFields(event: UsageEvent): UsageEvent {
  const {
    actor: _actor,
    peopleGeneration: _generation,
    area: _area,
    ...billing
  } = event as UsageEvent & Partial<Record<'actor' | 'peopleGeneration' | 'area', unknown>>;
  return billing;
}

/** UTC day of an epoch millisecond time, `YYYY-MM-DD`. */
function utcDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

export function groupEventsByUser(
  events: ReadonlyArray<UsageEvent>,
): Map<string, ReadonlyArray<UsageEvent>> {
  const grouped = new Map<string, Array<UsageEvent>>();
  for (const event of events) {
    const existing = grouped.get(event.userId);
    if (existing) {
      existing.push(event);
    } else {
      grouped.set(event.userId, [event]);
    }
  }
  return grouped;
}

export async function processUsageEventBatch(
  batch: MessageBatch<unknown>,
  env: ApiEnv['Bindings'],
): Promise<void> {
  let signingKey: string;
  try {
    signingKey = await ensureUsageSigningKey(env.ROUTING, env.JWT_SECRET);
  } catch (error) {
    console.error('[usage-queue] could not load signing key:', error);
    batch.retryAll();
    return;
  }

  const verified = await Promise.all(
    batch.messages.map(async (message) => {
      const envelope = await verifyUsageEnvelope<UsageEvent>(message.body, signingKey);
      if (!envelope) {
        return null;
      }
      const event = validSignedEvent(envelope.source, envelope.event);
      // Cloudflare stamps each message with its enqueue time — which is when
      // dispatch metered the response at the edge. Keep it: the 5xx alert window
      // must report when the errors happened, not when this consumer drained the
      // batch (a backlog or a retried batch can put hours between the two).
      // Defensive fallback because this is also the billing path.
      return event
        ? {
            event: withoutPeopleFields(event),
            people: parsePeopleFields(envelope.source, envelope.event),
            at: message.timestamp instanceof Date ? message.timestamp.getTime() : Date.now(),
            message,
          }
        : null;
    }),
  );
  const authenticatedRecords = verified.filter((record) => record !== null);
  if (authenticatedRecords.length === 0) {
    // Legacy tenant producers and malformed/forged envelopes have no
    // authority. Acknowledge them so an old deployment cannot cause an
    // endless retry loop after the consumer upgrade.
    batch.ackAll();
    return;
  }

  const db = createDb(env.HYPERDRIVE.connectionString);
  let ownershipSnapshot: Awaited<ReturnType<typeof getProjectUsageOwnershipSnapshot>>;
  try {
    ownershipSnapshot = await getProjectUsageOwnershipSnapshot(
      db,
      authenticatedRecords.map(({ event }) => event.projectId),
    );
  } catch (error) {
    console.error('[usage-queue] project ownership lookup failed:', error);
    batch.retryAll();
    return;
  }
  const projects = ownershipSnapshot.projects;
  const projectsById = new Map(projects.map((project) => [project.id, project]));
  const ownershipPeriodsByProject = new Map<
    string,
    Array<(typeof ownershipSnapshot.ownershipPeriods)[number]>
  >(projects.map((project) => [project.id, []]));
  for (const period of ownershipSnapshot.ownershipPeriods) {
    ownershipPeriodsByProject.get(period.project_id)?.push(period);
  }
  const records = authenticatedRecords.flatMap(({ event, people, at, message }) => {
    const project = projectsById.get(event.projectId);
    if (!project) {
      return [];
    }
    // Queue enqueue time is the single attribution timestamp. Managed Sandbox
    // is hard-disabled; split interval attribution is deferred until reintroduction.
    const occurredAt = at;
    const ownershipPeriod = ownershipPeriodsByProject
      .get(event.projectId)
      ?.find(
        (period) =>
          Date.parse(period.starts_at) <= occurredAt &&
          (period.ends_at === null || occurredAt < Date.parse(period.ends_at)),
      );
    const ownerUserId = ownershipPeriod?.owner_user_id ?? project.user_id;
    // PostgreSQL owns account identity and the canonical slug. Producer
    // hints are never forwarded into enforcement or alert routing. Ownership
    // is resolved at the event timestamp so a delayed queue message crossing
    // a transfer remains billed to the correct account.
    return [
      {
        event: {
          ...event,
          userId: ownerUserId,
          slug: project.slug,
          enqueuedAt: occurredAt,
          currentOwner:
            project.status !== 'deleting' &&
            (ownershipPeriod ? ownershipPeriod.ends_at === null : true),
          ownershipStartedAt: ownershipPeriod?.starts_at ?? project.created_at,
        },
        people,
        at,
        message,
      },
    ];
  });
  const events = records.map((record) => record.event);

  const grouped = [...groupEventsByUser(events).entries()];

  const recordedUsers = new Set<string>();
  const results = await Promise.allSettled(
    grouped.map(async ([userId, userEvents]) => {
      // Resolve every account so request and sandbox accounting share the same ledger.
      const user = await getUser(db, userId);
      if (!user) {
        return;
      } // Unknown user, skip
      const doId = env.USAGE_COUNTER.idFromName(userId);
      const stub = env.USAGE_COUNTER.get(doId);
      const res = await stub.fetch(
        new Request('https://do/record', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            events: userEvents,
            plan: user.plan,
            userId,
            billingPeriodStart: getCurrentBillingPeriodStart(
              user.billing_cycle_start ?? user.created_at,
            ).toISOString(),
          }),
        }),
      );

      if (!res.ok) {
        throw new Error(`DO /record failed for user ${userId}: ${res.status}`);
      }
      recordedUsers.add(userId);
    }),
  );

  // Request counts are not deduplicated, so retry only the messages of users
  // whose UsageCounter call failed and acknowledge everything else. Route 5xx
  // events only for recorded users to avoid double-counting on redelivery.
  const failedUsers = new Set(
    grouped.flatMap(([userId], index) => (results[index].status === 'rejected' ? [userId] : [])),
  );
  if (recordedUsers.size) {
    // Best-effort: route project 5xx events to ErrorAlertMonitor (failures
    // don't block ack). Platform-owned static storage failures remain billed
    // and visible in request analytics, but do not tell users that their
    // application returned an error.
    const errorRecords = records.filter(
      ({ event }) =>
        recordedUsers.has(event.userId) &&
        event.status !== undefined &&
        event.status >= 500 &&
        !(event.failureKind !== undefined && PLATFORM_STATIC_ASSET_FAILURES.has(event.failureKind)),
    );
    if (errorRecords.length > 0) {
      const errorsByProject = new Map<
        string,
        { count: number; userId: string; slug: string; firstAt: number; lastAt: number }
      >();
      for (const { event, at } of errorRecords) {
        const existing = errorsByProject.get(event.projectId);
        if (existing) {
          existing.count++;
          existing.firstAt = Math.min(existing.firstAt, at);
          existing.lastAt = Math.max(existing.lastAt, at);
        } else {
          errorsByProject.set(event.projectId, {
            count: 1,
            userId: event.userId,
            slug: event.slug,
            firstAt: at,
            lastAt: at,
          });
        }
      }

      await Promise.allSettled(
        [...errorsByProject.entries()].map(
          async ([projectId, { count, userId, slug, firstAt, lastAt }]) => {
            const doId = env.ERROR_ALERT_MONITOR.idFromName(projectId);
            const stub = env.ERROR_ALERT_MONITOR.get(doId);
            const res = await stub.fetch(
              new Request('https://do/record', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ projectId, count, userId, slug, firstAt, lastAt }),
              }),
            );
            if (!res.ok) {
              console.error(
                `[error-alert] DO /record failed for project ${projectId}: ${res.status}`,
              );
            }
          },
        ),
      );
    }
  }

  const retried = new Set(
    records.flatMap(({ event, message }) => (failedUsers.has(event.userId) ? [message] : [])),
  );
  for (const message of batch.messages) {
    if (retried.has(message)) {
      message.retry();
    } else {
      message.ack();
    }
  }

  // People rows go last, after billing has settled every message. A message
  // that is retried writes again on redelivery, which the upsert absorbs.
  if (env.PLATFORM_RUNTIME_LOGS !== 'minimal') {
    const visits: Array<PeopleVisit> = [];
    for (const { event, people, at } of records) {
      const project = projectsById.get(event.projectId);
      if (
        people &&
        project?.status === 'active' &&
        project.people_enabled &&
        project.people_generation === people.generation
      ) {
        visits.push({
          projectId: event.projectId,
          generation: people.generation,
          actor: people.actor,
          at,
          day: utcDay(at),
          ...(people.area !== undefined && { area: people.area }),
        });
      }
    }
    await recordPeople(db, visits);
  }
}
