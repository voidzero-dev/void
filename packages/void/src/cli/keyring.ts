import { Entry } from '@napi-rs/keyring';

/** The system keychain is locked or unavailable, as opposed to holding no entry. */
export class KeychainUnavailableError extends Error {}

/**
 * A missing entry is `null` (or `false` from delete). A locked or unavailable keychain throws, so
 * callers never mistake a failed read for an absent credential and replace it.
 */
function withKeychain<T>(operation: () => T): T {
  try {
    return operation();
  } catch (error) {
    throw new KeychainUnavailableError(
      `keychain: The system keychain is locked or unavailable (${error instanceof Error ? error.message : String(error)}). Unlock it, or set one up, and try again.`,
      { cause: error },
    );
  }
}

export function readKeyringPassword(service: string, account: string): string | null {
  return withKeychain(() => new Entry(service, account).getPassword());
}

export function writeKeyringPassword(service: string, account: string, password: string): boolean {
  try {
    new Entry(service, account).setPassword(password);
    return true;
  } catch {
    return false;
  }
}

/** Returns false when there was no saved entry to delete. */
export function deleteKeyringPassword(service: string, account: string): boolean {
  return withKeychain(() => new Entry(service, account).deletePassword());
}
