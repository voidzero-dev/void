import { isRecord } from './is-record.ts';

export type SandboxSizeName =
  | 'lite'
  | 'basic'
  | 'standard-1'
  | 'standard-2'
  | 'standard-3'
  | 'standard-4';
/** A size in numbers. Cloudflare's smallest is 1/16 vCPU, 256 MiB and 2,000 MB. */
export type SandboxCustomSize = { vcpu: number; memoryMib: number; diskMb: number };

/** Cloudflare's named container sizes, smallest first: vCPU, memory in MiB and disk in MB. */
const SANDBOX_SIZES: Readonly<Record<SandboxSizeName, SandboxCustomSize>> = {
  lite: { vcpu: 1 / 16, memoryMib: 256, diskMb: 2000 },
  basic: { vcpu: 1 / 4, memoryMib: 1024, diskMb: 4000 },
  'standard-1': { vcpu: 1 / 2, memoryMib: 4096, diskMb: 8000 },
  'standard-2': { vcpu: 1, memoryMib: 6144, diskMb: 12_000 },
  'standard-3': { vcpu: 2, memoryMib: 8192, diskMb: 16_000 },
  'standard-4': { vcpu: 4, memoryMib: 12_288, diskMb: 20_000 },
};

/** How large a Sandbox is: one of Cloudflare's named sizes, or your own. */
export type SandboxInstanceType = SandboxSizeName | SandboxCustomSize;
/** The largest Sandbox a plan allows. `none` leaves it to Cloudflare's own limits. */
export type SandboxMaxInstanceType = SandboxSizeName | 'none';

/** The names in `SANDBOX_SIZES`, smallest first. */
export const SANDBOX_SIZE_NAMES: ReadonlyArray<SandboxSizeName> = [
  'lite',
  'basic',
  'standard-1',
  'standard-2',
  'standard-3',
  'standard-4',
];
/** The size of a Sandbox when neither the config nor the code picks one. */
export const DEFAULT_SANDBOX_INSTANCE_TYPE: SandboxSizeName = 'lite';
/** The limit a plan starts with: the largest named size. */
export const DEFAULT_SANDBOX_MAX_INSTANCE_TYPE: SandboxSizeName = 'standard-4';
/** What a size must be, to follow the name of the option in an error. */
export const SANDBOX_INSTANCE_TYPE_RULE: string = `must be ${SANDBOX_SIZE_NAMES.join(', ')}, or { vcpu, memoryMib, diskMb } with at least 0.0625 vCPU, 256 MiB and 2000 MB, in whole MiB and MB.`;

function isAtLeast(value: unknown, min: number): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= min;
}

function isSandboxSizeName(value: unknown): value is SandboxSizeName {
  return typeof value === 'string' && Object.hasOwn(SANDBOX_SIZES, value);
}

export function isSandboxMaxInstanceType(value: unknown): value is SandboxMaxInstanceType {
  return value === 'none' || isSandboxSizeName(value);
}

/**
 * Whether Cloudflare could start a Sandbox of this size. It has a maximum too, but raises it for an
 * account on request, so only Cloudflare can refuse a size for being too large.
 */
export function isSandboxInstanceType(value: unknown): value is SandboxInstanceType {
  if (!isRecord(value)) {
    return isSandboxSizeName(value);
  }
  const { vcpu, memoryMib, diskMb, ...unknown } = value;
  const { lite } = SANDBOX_SIZES;
  return (
    Object.keys(unknown).length === 0 &&
    isAtLeast(vcpu, lite.vcpu) &&
    isAtLeast(memoryMib, lite.memoryMib) &&
    isAtLeast(diskMb, lite.diskMb) &&
    Number.isSafeInteger(memoryMib) &&
    Number.isSafeInteger(diskMb)
  );
}

export function sandboxSize(instanceType: SandboxInstanceType): SandboxCustomSize {
  return typeof instanceType === 'string' ? SANDBOX_SIZES[instanceType] : instanceType;
}

/** One text for each size, whatever order its numbers were written in. */
export function sandboxInstanceTypeText(instanceType: SandboxInstanceType): string {
  if (typeof instanceType === 'string') {
    return instanceType;
  }
  const { vcpu, memoryMib, diskMb } = instanceType;
  return JSON.stringify({ vcpu, memoryMib, diskMb });
}

/** A size for people: `standard-2`, or `1 vCPU, 8 GiB, 10 GB`. */
export function formatSandboxInstanceType(instanceType: SandboxInstanceType): string {
  if (typeof instanceType === 'string') {
    return instanceType;
  }
  const { vcpu, memoryMib, diskMb } = instanceType;
  const memory = memoryMib % 1024 === 0 ? `${memoryMib / 1024} GiB` : `${memoryMib} MiB`;
  const disk = diskMb % 1000 === 0 ? `${diskMb / 1000} GB` : `${diskMb} MB`;
  return `${vcpu} vCPU, ${memory}, ${disk}`;
}

/** Why a plan refuses a Sandbox of this size, or `null` when vCPU, memory and disk all fit. */
export function sandboxSizeLimitError(
  instanceType: SandboxInstanceType,
  max: SandboxMaxInstanceType,
): string | null {
  if (max === 'none') {
    return null;
  }
  const size = sandboxSize(instanceType);
  const limit = SANDBOX_SIZES[max];
  return size.vcpu > limit.vcpu || size.memoryMib > limit.memoryMib || size.diskMb > limit.diskMb
    ? `This Sandbox asks for ${formatSandboxInstanceType(instanceType)}, and the plan allows up to ${max}.`
    : null;
}
