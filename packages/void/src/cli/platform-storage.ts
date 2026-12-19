import { isR2LocationHint, R2_LOCATION_HINTS } from '@void/deploy-core';
import type { R2LocationHint } from '@void/deploy-core';

export type PlatformStorageLocation = R2LocationHint | 'automatic';

export function parsePlatformStorageLocation(value: string): PlatformStorageLocation {
  if (value !== 'automatic' && !isR2LocationHint(value)) {
    throw new Error(
      `platform: --storage-location must be automatic or one of: ${R2_LOCATION_HINTS.join(', ')}.`,
    );
  }
  return value;
}
