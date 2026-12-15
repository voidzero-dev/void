const REVOKE_PREFIX = 'revoke:';
/** How long a topic refuses subscriptions an owner had authorized before it was revoked. */
const REVOKE_MEMORY_MS = 5 * 60_000;

/**
 * The owners a topic revoked in the last five minutes, kept in its storage. A subscribe that
 * `onSubscribe` allowed just before a revoke could otherwise land just after it.
 */
export class RevokeMemory {
  private revokes: Map<string, number> | null = null;

  constructor(private readonly storage: DurableObjectStorage) {}

  async record(owner: string, revokedAt: number): Promise<void> {
    const revokes = await this.load();
    const latest = Math.max(revokes.get(owner) ?? 0, revokedAt);
    revokes.set(owner, latest);
    await this.storage.put(`${REVOKE_PREFIX}${owner}`, latest);
  }

  /** Whether `owner` was revoked after `authorizedAt`, within the last five minutes. */
  async refuses(owner: string | null | undefined, authorizedAt = 0): Promise<boolean> {
    if (!owner) {
      return false;
    }
    const revokedAt = (await this.load()).get(owner);
    // Both times come from Workers' clocks, possibly on different machines. Cloudflare keeps
    // them synchronized, so the race this closes is only as tight as that synchronization.
    return (
      revokedAt !== undefined &&
      revokedAt > Date.now() - REVOKE_MEMORY_MS &&
      authorizedAt <= revokedAt
    );
  }

  /** Forgets revokes older than five minutes and returns how many remain. */
  async expire(): Promise<number> {
    const revokes = await this.load();
    const expired = [...revokes].filter(
      ([, revokedAt]) => revokedAt <= Date.now() - REVOKE_MEMORY_MS,
    );
    for (const [owner] of expired) {
      revokes.delete(owner);
    }
    if (expired.length > 0) {
      await this.storage.delete(expired.map(([owner]) => `${REVOKE_PREFIX}${owner}`));
    }
    return revokes.size;
  }

  private async load(): Promise<Map<string, number>> {
    if (!this.revokes) {
      const stored = await this.storage.list<number>({ prefix: REVOKE_PREFIX });
      const revokes = new Map<string, number>();
      for (const [key, revokedAt] of stored) {
        revokes.set(key.slice(REVOKE_PREFIX.length), revokedAt);
      }
      this.revokes ??= revokes;
    }
    return this.revokes;
  }
}
