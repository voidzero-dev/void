import { PLATFORM_HEADER_SPECS } from './platform-headers.ts';
import { VoidHeader } from './void-headers.ts';
import type { VoidHeaderSpec } from './void-headers.ts';

/**
 * Every registered header, public and platform-only. Internal to `@void/edge`: the registry tests
 * and the edge strip read it. The annotation checks each entry against its level's prefix.
 */
export const VOID_HEADER_SPECS: ReadonlyArray<VoidHeaderSpec> = [
  ...Object.values(VoidHeader),
  ...PLATFORM_HEADER_SPECS,
];
